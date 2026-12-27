import { randomBytes } from 'node:crypto';
import { type BbPluginApi, defineCli, cliCommand } from '@get-bb/plugin-sdk';
import WebSocket from 'ws';
import { hostContract, keyName, rpcContract, viewerAddress } from './contract.js';
import { languageOptions } from './i18n.js';

const TRANSPORTS = { 'BB network (bb connect)': 'bb', 'LAN / VPN': 'network' } as const;
type TransportLabel = keyof typeof TRANSPORTS;
const HOST_KEY = 'hostId';
const ADDRESSES_KEY = 'networkAddresses';
const PROXY_TOKEN_TTL_MS = 60_000;
const MAX_PENDING_MESSAGES = 64;

function isUnenrolledHostError(error: unknown): boolean {
  const err = error as { code?: unknown; body?: { code?: unknown }; message?: unknown } | null;
  if (err?.code === 'connect_host_unenrolled' || err?.body?.code === 'connect_host_unenrolled') return true;
  const message = String(err?.message ?? error ?? '');
  return message.includes('connect_host_unenrolled') || message.includes('has no bb connect machine credential');
}

function toUint8Array(data: WebSocket.RawData): Uint8Array {
  if (Buffer.isBuffer(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (Array.isArray(data)) {
    const joined = Buffer.concat(data);
    return new Uint8Array(joined.buffer, joined.byteOffset, joined.byteLength);
  }
  return new Uint8Array(data);
}

function validCloseCode(code: number): number {
  return code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 && code !== 1015 ? code : 1000;
}

export default async function plugin(bb: BbPluginApi) {
  const proxyTokens = new Map<string, { target: string; origin: string; expiresAt: number }>();
  const activeUpstreams = new Set<WebSocket>();

  function issueProxyToken(target: string, origin: string): string {
    const now = Date.now();
    for (const [key, entry] of proxyTokens) {
      if (entry.expiresAt <= now) proxyTokens.delete(key);
    }
    const token = randomBytes(32).toString('hex');
    proxyTokens.set(token, { target, origin, expiresAt: now + PROXY_TOKEN_TTL_MS });
    return token;
  }

  function consumeProxyToken(token: string) {
    const entry = proxyTokens.get(token);
    if (!entry) return null;
    proxyTokens.delete(token);
    return entry.expiresAt > Date.now() ? entry : null;
  }

  bb.http.experimental_websocket('/ws', ({ url, headers }) => {
    const entry = consumeProxyToken(url.searchParams.get('token') ?? '');
    const reqOrigin = headers.get('origin');
    if (!entry || (reqOrigin && reqOrigin !== entry.origin)) {
      return {
        onOpen: socket => socket.close(4003, 'invalid or expired viewer token'),
      };
    }

    let upstream: WebSocket | null = null;
    const pending: (string | Uint8Array)[] = [];
    const closeUpstream = () => {
      if (!upstream) return;
      const current = upstream;
      upstream = null;
      activeUpstreams.delete(current);
      if (current.readyState === WebSocket.OPEN || current.readyState === WebSocket.CONNECTING) {
        current.close();
      }
    };

    return {
      onOpen: client => {
        const ws = new WebSocket(entry.target, { headers: { origin: entry.origin } });
        upstream = ws;
        activeUpstreams.add(ws);
        ws.on('open', () => {
          for (const msg of pending.splice(0)) ws.send(msg);
        });
        ws.on('message', (data, isBinary) => {
          if (client.readyState !== 1) return;
          client.send(isBinary ? toUint8Array(data) : String(data));
        });
        ws.on('close', (code, reason) => {
          activeUpstreams.delete(ws);
          if (upstream === ws) upstream = null;
          if (client.readyState === 1) client.close(validCloseCode(code), reason.toString().slice(0, 120));
        });
        ws.on('error', () => {
          activeUpstreams.delete(ws);
          if (upstream === ws) upstream = null;
          if (client.readyState === 1) client.close(1011, 'upstream viewer error');
        });
      },
      onMessage: (_client, data) => {
        if (!upstream) return;
        if (upstream.readyState === WebSocket.OPEN) upstream.send(data);
        else if (upstream.readyState === WebSocket.CONNECTING && pending.length < MAX_PENDING_MESSAGES) pending.push(data);
      },
      onClose: closeUpstream,
      onError: closeUpstream,
    };
  }, { auth: 'local' });

  bb.onDispose(() => {
    proxyTokens.clear();
    for (const ws of activeUpstreams) ws.terminate();
    activeUpstreams.clear();
  });

  const settings = bb.settings.define({
    language: { type: 'select', label: 'Language', options: languageOptions, default: 'Auto / Browser' },
    transport: {
      type: 'select', label: 'Connection', options: Object.keys(TRANSPORTS), default: 'BB network (bb connect)',
      description: 'BB network streams through bb connect (or the local bb server for this machine). LAN / VPN connects the browser straight to the Android host.',
    },
    port: { type: 'number', label: 'Viewer port on the Android host', default: 6090 },
  });
  const client = bb.hosts.experimental_client({ contract: hostContract });
  // A disconnected host fails every call; name it so the panel and CLI say which host is down.
  const host = {
    call: (async (method, input, options) => {
      try { return await client.call(method, input, options); }
      catch (error) {
        const item = (await hosts()).find(entry => entry.id === options.hostId);
        if (item && !item.online) throw new Error(`hostOffline: ${item.name}`);
        throw error;
      }
    }) as typeof client.call,
  };
  const config = async () => {
    const values = await settings.get();
    return { ...values, transport: TRANSPORTS[values.transport as TransportLabel] ?? 'bb' };
  };

  const addresses = async () => (await bb.storage.kv.get<string[]>(ADDRESSES_KEY)) ?? [];

  async function hosts() {
    const list = await bb.sdk.hosts.list();
    return list.map(item => ({ id: item.id, name: item.name, online: item.status === 'connected' }));
  }

  async function viewerUrl(hostId: string, port: number, token: string, transport: 'bb' | 'network', address: string, origin: string) {
    if (transport === 'bb') {
      try {
        bb.hosts.declareSharedPorts(hostId, [port]);
        const tunnel = await bb.hosts.ensureSharedPortTunnel(hostId);
        return `wss://${tunnel.label}--${port}.${tunnel.baseDomain}/ws?token=${token}`;
      } catch (error) {
        if (!isUnenrolledHostError(error)) throw error;
        const target = `ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`;
        const proxyToken = issueProxyToken(target, origin);
        return `${origin.replace(/^http/i, 'ws')}/api/v1/plugins/${bb.pluginId}/http/ws?token=${encodeURIComponent(proxyToken)}`;
      }
    }
    return `ws://${address}:${port}/ws?token=${token}`;
  }

  bb.rpc.register(rpcContract, {
    config: async () => {
      const { language, transport } = await config();
      return { language, transport, hostId: (await bb.storage.kv.get<string>(HOST_KEY)) ?? null };
    },
    hosts,
    select: async ({ hostId }) => { await bb.storage.kv.set(HOST_KEY, hostId); return null; },
    state: ({ hostId }) => host.call('state', null, { hostId }),
    start: ({ hostId, avd }) => host.call('start', { avd }, { hostId }),
    stop: ({ hostId, serial }) => host.call('stop', { serial }, { hostId }),
    open: async ({ hostId, serial, origin }) => {
      const { transport, port } = await config();
      const state = await host.call('state', null, { hostId });
      const address = transport === 'network' ? viewerAddress(state.addresses, await addresses()) : 'loopback';
      const opened = await host.call('open', { serial, listen: { bind: address, port, origin } }, { hostId });
      return { url: await viewerUrl(hostId, opened.port, opened.token, transport, address, origin) };
    },
    addresses,
    setAddresses: async ({ addresses: next }) => { await bb.storage.kv.set(ADDRESSES_KEY, [...new Set(next)]); return null; },
    close: async ({ hostId }) => {
      await host.call('close', null, { hostId });
      try { bb.hosts.declareSharedPorts(hostId, []); } catch (error) {
        if (!isUnenrolledHostError(error)) throw error;
      }
      return null;
    },
  });

  /** CLI target: `--host` (name or id) or the host last chosen in the panel. */
  async function resolveHost(requested: string | undefined): Promise<string> {
    const wanted = requested ?? (await bb.storage.kv.get<string>(HOST_KEY));
    if (!wanted) throw new Error('Choose a host with --host or in the Android Emulator panel.');
    const match = (await hosts()).find(item => item.id === wanted || item.name === wanted);
    if (!match) throw new Error(`Unknown host: ${wanted}`);
    return match.id;
  }
  async function activeSerial(hostId: string, requested: string | undefined): Promise<string> {
    if (requested) return requested;
    const state = await host.call('state', null, { hostId });
    const ready = state.devices.filter(device => device.state === 'device');
    const serial = state.active ?? (ready.length === 1 ? ready[0].serial : null);
    if (!serial) throw new Error('Pass --serial: several or no devices are running.');
    return serial;
  }

  const json = { type: 'boolean' as const, description: 'JSON output' };
  const hostOption = { type: 'string' as const, description: 'bb host name or id (default: the host chosen in the panel)' };
  const serialOption = { type: 'string' as const, description: 'Device serial, e.g. emulator-5554 (default: the active device)' };
  const done = (value: unknown, asJson: boolean | undefined, text: string) => ({ exitCode: 0, stdout: asJson ? JSON.stringify(value) : text });

  bb.cli.register(defineCli({ name: 'android-emulator', summary: 'Android emulators on bb hosts', commands: {
    hosts: cliCommand({ summary: 'bb hosts available for Android', options: { json }, run: async input => {
      const list = await hosts();
      return done(list, input.options.json, list.map(item => `${item.name}\t${item.id}\t${item.online ? 'online' : 'offline'}`).join('\n'));
    } }),
    list: cliCommand({ summary: 'Environment checks, AVDs and running devices', options: { host: hostOption, json }, run: async (input, ctx) => {
      const state = await host.call('state', null, { hostId: await resolveHost(input.options.host), signal: ctx.signal });
      const text = [
        ...state.checks.map(check => `${check.ok ? 'ok  ' : 'FAIL'} ${check.id}: ${check.detail}`),
        `avds: ${state.avds.join(', ') || '-'}`,
        ...state.devices.map(device => `device ${device.serial} ${device.state}${device.avd ? ` (${device.avd})` : ''}${device.serial === state.active ? ' [active]' : ''}`),
      ].join('\n');
      return done(state, input.options.json, text);
    } }),
    start: cliCommand({ summary: 'Start an AVD without a window; it keeps running after the panel closes',
      positionals: [{ name: 'avd', description: 'AVD name from list', required: true }], options: { host: hostOption, json },
      run: async (input, ctx) => {
        const result = await host.call('start', { avd: input.positionals.avd }, { hostId: await resolveHost(input.options.host), signal: ctx.signal });
        return done(result, input.options.json, `Starting ${input.positionals.avd}. Log: ${result.log}`);
      } }),
    stop: cliCommand({ summary: 'Shut down an emulator; unsaved state may be lost',
      positionals: [{ name: 'serial', description: 'Serial from list', required: true }], options: { host: hostOption, json },
      run: async (input, ctx) => {
        await host.call('stop', { serial: input.positionals.serial }, { hostId: await resolveHost(input.options.host), signal: ctx.signal });
        return done(null, input.options.json, `Stopped ${input.positionals.serial}`);
      } }),
    key: cliCommand({ summary: 'Press an Android system button',
      options: { key: { type: 'enum', values: keyName.options, required: true, description: 'back, home, recent, power, volUp or volDown' }, serial: serialOption, host: hostOption, json },
      run: async (input, ctx) => {
        const hostId = await resolveHost(input.options.host);
        const serial = await activeSerial(hostId, input.options.serial);
        await host.call('key', { serial, key: input.options.key }, { hostId, signal: ctx.signal });
        return done(null, input.options.json, `Pressed ${input.options.key} on ${serial}`);
      } }),
    paste: cliCommand({ summary: 'Paste text into the focused field (do not pass secrets through the CLI)',
      positionals: [{ name: 'text', description: 'Text up to 64 KB', required: true }], options: { serial: serialOption, host: hostOption, json },
      run: async (input, ctx) => {
        const hostId = await resolveHost(input.options.host);
        const serial = await activeSerial(hostId, input.options.serial);
        await host.call('paste', { serial, text: input.positionals.text }, { hostId, signal: ctx.signal });
        return done(null, input.options.json, `Pasted ${input.positionals.text.length} characters on ${serial}`);
      } }),
  } }));
}
