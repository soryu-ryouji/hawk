import { describe, expect, it } from 'vitest';
import { parseTailscalePeerIPv4s } from './lan';

describe('parseTailscalePeerIPv4s', () => {
  it('只取 Peer 的 IPv4 地址并去重排序，不包含 Self 与非地址字段', () => {
    const output = JSON.stringify({
      Self: { TailscaleIPs: ['100.64.0.2', 'fd7a:115c:a1e0::2'] },
      Peer: {
        a: { TailscaleIPs: ['100.64.0.5', 'fd7a:115c:a1e0::5'] },
        b: { TailscaleIPs: ['100.64.0.3', '100.64.0.5', 'not-an-ip'] },
        c: { TailscaleIPs: [] },
        d: {},
      },
    });
    expect(parseTailscalePeerIPv4s(output)).toEqual(['100.64.0.3', '100.64.0.5']);
  });

  it('无效 JSON 或缺少 Peer 时返回空数组', () => {
    expect(parseTailscalePeerIPv4s('')).toEqual([]);
    expect(parseTailscalePeerIPv4s('not json')).toEqual([]);
    expect(parseTailscalePeerIPv4s('{"Peer":null}')).toEqual([]);
  });
});
