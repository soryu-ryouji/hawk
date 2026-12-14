import variant from '@jitl/quickjs-singlefile-cjs-release-sync';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';

export interface Job {
  source: string;
  methods: string[];
  command?: string;
  ids?: string[];
  input?: string;
}

// 这段引导代码只在 QuickJS 内运行。两端只交换 JSON，宿主函数与对象都不进入脚本环境。
const bootstrap = `
const channel = (() => {
  let definition;
  let result;
  const pending = [];
  const api = {
    define(plugin) {
      if (definition) throw Error('每个文件只能注册一个插件');
      definition = plugin;
    }
  };
  return {
    init(methods) {
      for (const name of methods) {
        api[name] = (args = {}) => new Promise((resolve, reject) => {
          pending.push({ name, args, resolve, reject });
        });
      }
      globalThis.hawk = Object.freeze(api);
    },
    inspect() {
      if (!definition || !Array.isArray(definition.commands)) throw Error('请用 hawk.define 注册插件和命令');
      const commands = definition.commands.map(({ id, title, scope, run }) => {
        if (typeof run !== 'function') throw Error('命令缺少 run 函数');
        return { id, title, scope };
      });
      return { ...definition, commands };
    },
    start(id, context) {
      const command = definition.commands.find(c => c.id === id);
      if (!command) throw Error('找不到插件命令');
      Promise.resolve(command.run(context)).then(
        value => result = { done:true, value: value ?? null },
        error => result = { error: String(error) }
      );
    },
    step() {
      if (result) return result;
      if (!pending.length) throw Error('命令未完成，请检查未解决的 Promise');
      const {name, args} = pending[0];
      return {name, args};
    },
    reply({value,error}) {
      const next = pending.shift();
      if (error) next.reject(Error(error));
      else next.resolve(value);
    }
  };
})();
`;

export async function executeScript(job: Job, invoke: (name: string, input: unknown) => Promise<unknown>) {
  const engine = await newQuickJSWASMModuleFromVariant(variant);
  const vm = engine.newContext();
  const runtime = vm.runtime;
  runtime.setMemoryLimit(24 * 1024 * 1024);
  runtime.setMaxStackSize(512 * 1024);
  let deadline = Date.now() + 750;
  runtime.setInterruptHandler(() => Date.now() > deadline);
  const evaluate = (code: string, read = false) => {
    const handle = vm.unwrapResult(vm.evalCode(code, 'plugin.js', { type: 'global' }));
    try {
      if (!read) return;
      const text = vm.getString(handle);
      if (text.length > 65536) throw new Error('插件消息超过 64 KB');
      return JSON.parse(text);
    } finally {
      handle.dispose();
    }
  };
  try {
    evaluate(bootstrap + '\nchannel.init(' + JSON.stringify(job.methods) + ')');
    evaluate(job.source);
    if (!job.command) return evaluate('JSON.stringify(channel.inspect())', true);
    evaluate('channel.start(' + JSON.stringify(job.command) + ',' + JSON.stringify({ ids: job.ids ?? [], input: job.input ?? '' }) + ')');
    for (let count = 0; count <= 64; count++) {
      const jobs = runtime.executePendingJobs(1024);
      vm.unwrapResult(jobs);
      const next = evaluate('JSON.stringify(channel.step())', true);
      if (next.error) throw new Error(String(next.error));
      if (next.done) return next.value;
      if (count === 64) throw new Error('单次命令最多调用 64 次 API');
      let reply;
      try {
        reply = { value: await invoke(next.name, next.args) };
      } catch (e) {
        reply = { error: e instanceof Error ? e.message : String(e) };
      }
      deadline = Date.now() + 750;
      evaluate('channel.reply(' + JSON.stringify(reply) + ')');
    }
  } finally {
    vm.dispose();
  }
}
