// 启动阶段状态机：连接就绪前应用只显示启动屏（StartingScreen.vue）。
// Electron 由主进程推送（hawk:server-started / hawk:server-error / hawk:server-progress）；
// 纯浏览器（局域网查看）无 IPC，自行轮询 /app/startup 直至 ready/error（401 转 ConnectScreen）。
import { onMounted, onUnmounted, ref } from 'vue';
import { api } from '@/shared/api/endpoints';
import { ApiError, configureApi } from '@/shared/api/client';
import { setConnectionLabel } from '@/shared/connection';
import { hasShell, shell } from '@/shared/lib/platform';
import type { ServerFailure } from '@/shared/types';

export interface ServerProgress {
  phase: string;
  processed: number;
  total: number;
}

export type { ServerFailure };

interface StartupHandlers {
  onReady(): void;
  onDisconnected(): void;
  onFailure(failure: ServerFailure): void;
  onRestart(): void;
  onLost(label: string | null, initial?: boolean): void;
  onRestored(label: string): void;
}

export function useStartup(handlers: StartupHandlers) {
  const progress = ref<ServerProgress | null>(null);
  const subscriptions: (() => void)[] = [];
  let disposed = false;

  let pollTimer = 0;
  let polling = false;

  /** 浏览器路径：轮询启动状态。Electron 路径（有 hawkShell）为空操作，就绪走 IPC */
  async function poll(): Promise<void> {
    if (polling || hasShell || disposed) return;
    clearTimeout(pollTimer);
    polling = true;
    try {
      const s = await api.startupStatus();
      if (disposed) return;
      if (s.status === 'ready') return handlers.onReady();
      if (s.status === 'error') return handlers.onFailure({ message: s.message ?? '初始索引构建失败' });
      progress.value = {
        phase: s.phase ?? 'scan',
        processed: Number(s.processed ?? 0),
        total: Number(s.total ?? 0),
      };
    } catch (e) {
      if (disposed) return;
      if (e instanceof ApiError && e.httpStatus === 401) return handlers.onFailure({ message: 'UNAUTHORIZED' });
      // 服务还未监听，稍后重试。
    } finally {
      polling = false;
    }
    pollTimer = window.setTimeout(poll, 400);
  }

  onMounted(() => {
    if (!hasShell) {
      return;
    }
    // 页面可能晚于主进程事件挂载。首次快照只补齐尚未收到的状态，不能覆盖之后的推送。
    let awaitingSnapshot = true;
    let health: { reconnecting: boolean; label: string } | undefined;
    let bootedKey: string | null = null;
    function connect(api: string, credential: string) {
      if (!api || !credential) return;
      awaitingSnapshot = false;
      const key = `${api}|${credential}`;
      if (bootedKey === key) return;
      bootedKey = key;
      configureApi({ api, credential });
      handlers.onReady();
    }

    subscriptions.push(
      shell.onServerProgress((p) => {
        progress.value = p;
      }),
      shell.onServerStarted((conn) => {
        setConnectionLabel();
        connect(conn.address, conn.admin_token);
      }),
      shell.onConnectionChanged((conn) => {
        setConnectionLabel(conn);
        if (conn) return connect(conn.api_base, conn.credential);
        awaitingSnapshot = false;
        bootedKey = null;
        handlers.onDisconnected();
        configureApi(null);
      }),
      shell.onServerRestarting(() => {
        progress.value = null;
        awaitingSnapshot = false;
        bootedKey = null;
        handlers.onRestart();
        configureApi(null);
      }),
      shell.onServerError((error) => {
        awaitingSnapshot = false;
        bootedKey = null;
        handlers.onFailure(error);
        configureApi(null);
      }),
      shell.onConnectionLost(({ label }) => {
        bootedKey = null;
        health = { reconnecting: true, label };
        handlers.onLost(label);
      }),
      shell.onConnectionRestored(({ label }) => {
        health = { reconnecting: false, label };
        if (!awaitingSnapshot) handlers.onRestored(label);
      }),
    );

    void Promise.all([shell.getConnection().catch(() => null), shell.getConnectionState().catch(() => null), shell.getServerError().catch(() => null)]).then(
      ([conn, state, error]) => {
        if (disposed || !awaitingSnapshot) return;
        awaitingSnapshot = false;
        setConnectionLabel(conn);
        const current = health ?? state;
        if (current?.reconnecting) {
          // 断线时只记住目标地址，收到恢复事件后才拉取数据。
          if (conn) configureApi({ api: conn.api_base, credential: conn.credential });
          handlers.onLost(current.label, true);
        } else if (conn) {
          connect(conn.api_base, conn.credential);
        } else if (health) {
          handlers.onRestored(health.label);
        } else if (error) {
          handlers.onFailure(error);
        }
      },
    );
  });
  onUnmounted(() => {
    disposed = true;
    clearTimeout(pollTimer);
    for (const unsubscribe of subscriptions) unsubscribe();
  });

  return { progress, poll };
}
