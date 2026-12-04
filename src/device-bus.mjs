// 中心侧设备总线：以 TCP 一行一 JSON 的既有协议连接设备替身
// （tools/fixture-peer.mjs 或兼容实现）。
//   poll    -> 按偏移读取来件流（input...end），可把新记录汇入 MaintenanceService
//   command -> 下发办理/派发命令；transport-ack 只表示终端收到字节，
//              业务状态仍以对应现场来件为准（与 README 约定一致）。
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';

export class PeerClient {
  constructor({ id, host = '127.0.0.1', port, connectTimeoutMs = 5000 } = {}) {
    this.id = id;
    this.host = host;
    this.port = port;
    this.connectTimeoutMs = connectTimeoutMs;
    this.socket = null;
    this.lines = null;
    this.connected = false;
    this._chain = Promise.resolve();
    this._pending = new Map(); // 等待 transport-ack 的 command
    this._pollWaiter = null; // 当前串行 poll 请求
  }

  connect() {
    return new Promise((resolve, reject) => {
      const socket = createConnection({ host: this.host, port: this.port });
      this.socket = socket;
      const timer = setTimeout(() => {
        socket.destroy(new Error(`连接 ${this.host}:${this.port} 超时`));
      }, this.connectTimeoutMs);
      timer.unref?.();
      socket.once('connect', () => {
        clearTimeout(timer);
        this.connected = true;
        this.lines = createInterface({ input: socket, crlfDelay: Infinity });
        this.lines.on('line', (line) => this._onLine(line));
        socket.on('error', (err) => {
          this.connected = false;
          if (!this._connectedAtLeastOnce) reject(err);
          for (const [, p] of this._pending) p.reject(err);
          this._pending.clear();
          if (this._pollWaiter) {
            const w = this._pollWaiter;
            this._pollWaiter = null;
            clearTimeout(w.timer);
            w.reject(err);
          }
        });
        socket.on('close', () => {
          this.connected = false;
          for (const [, p] of this._pending) p.reject(new Error('peer connection closed'));
          this._pending.clear();
          if (this._pollWaiter) {
            const w = this._pollWaiter;
            this._pollWaiter = null;
            clearTimeout(w.timer);
            w.reject(new Error('peer connection closed'));
          }
        });
        this._connectedAtLeastOnce = true;
        resolve(this);
      });
      socket.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  _onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.kind === 'transport-ack' && msg.id && this._pending.has(msg.id)) {
      const p = this._pending.get(msg.id);
      this._pending.delete(msg.id);
      p.resolve(msg);
      return;
    }
    if (this._pollWaiter && (msg.kind === 'input' || msg.kind === 'end')) {
      const waiter = this._pollWaiter;
      if (msg.kind === 'input' && msg.stream === waiter.stream) {
        waiter.records.push({ offset: msg.offset, record: msg.record });
      } else if (msg.kind === 'end') {
        this._pollWaiter = null;
        clearTimeout(waiter.timer);
        waiter.resolve({ records: waiter.records, next: msg.next, complete: Boolean(msg.complete) });
      }
    }
  }

  /** 串行化请求，避免 poll 分页与 command 应答交错。 */
  _serialize(task) {
    const run = this._chain.then(task, task);
    this._chain = run.catch(() => {});
    return run;
  }

  poll(stream, offset = 0, limit = 1000) {
    return this._serialize(
      () =>
        new Promise((resolve, reject) => {
          if (!this.connected) return reject(new Error('peer not connected'));
          const timer = setTimeout(() => {
            if (this._pollWaiter === waiter) this._pollWaiter = null;
            reject(new Error(`poll ${stream} 超时`));
          }, this.connectTimeoutMs);
          timer.unref?.();
          const waiter = { stream, records: [], resolve, reject, timer };
          this._pollWaiter = waiter;
          this.socket.write(JSON.stringify({ op: 'poll', stream, offset, limit }) + '\n', (err) => {
            if (err) {
              clearTimeout(timer);
              this._pollWaiter = null;
              reject(err);
            }
          });
        }),
    );
  }

  command(id, data) {
    return this._serialize(
      () =>
        new Promise((resolve, reject) => {
          if (!this.connected) return reject(new Error('peer not connected'));
          const timer = setTimeout(() => {
            this._pending.delete(id);
            reject(new Error(`command ${id} 等待 transport-ack 超时`));
          }, this.connectTimeoutMs);
          timer.unref?.();
          this._pending.set(id, {
            resolve: (ack) => {
              clearTimeout(timer);
              resolve(ack);
            },
            reject: (err) => {
              clearTimeout(timer);
              reject(err);
            },
          });
          this.socket.write(JSON.stringify({ op: 'command', id, data }) + '\n', (err) => {
            if (err) {
              clearTimeout(timer);
              this._pending.delete(id);
              reject(err);
            }
          });
        }),
    );
  }

  close() {
    try {
      this.lines?.close();
      this.socket?.destroy();
    } catch {
      /* noop */
    }
    this.connected = false;
  }
}

/** 管理多个设备替身连接，并把 poll 到的新来件汇入服务。 */
export class DeviceBus {
  constructor(service) {
    this.service = service;
    this.peers = new Map(); // id -> {info, client, offsets:Map(stream,offset)}
  }

  async register(info) {
    const id = info.id || `${info.role || 'peer'}-${info.host}:${info.port}`;
    if (this.peers.has(id)) return this.peers.get(id).info;
    const client = new PeerClient({ id, host: info.host || '127.0.0.1', port: info.port });
    await client.connect();
    const entry = { info: { ...info, id, connected: true }, client, offsets: new Map() };
    this.peers.set(id, entry);
    this.service.db.peers.set(id, entry.info);
    client.socket?.on('close', () => {
      entry.info.connected = false;
    });
    return entry.info;
  }

  getClient(id) {
    return this.peers.get(id)?.client || null;
  }

  /** 从某 peer 的某流按已记录偏移继续读取，并把新记录喂给服务。 */
  async syncStream(id, stream, { maxPages = 20 } = {}) {
    const entry = this.peers.get(id);
    if (!entry) throw new Error(`未注册 peer ${id}`);
    let offset = entry.offsets.get(stream) || 0;
    const ingested = [];
    for (let page = 0; page < maxPages; page++) {
      const pageResult = await entry.client.poll(stream, offset, 1000);
      for (const item of pageResult.records) {
        const res = this.service.ingestPacket({ stream, record: item.record }, { source: `tcp:${id}` });
        ingested.push({ offset: item.offset, duplicate: res.duplicate });
      }
      offset = pageResult.next;
      entry.offsets.set(stream, offset);
      if (pageResult.complete) break;
    }
    this.service.regeneratePlan();
    return { peer: id, stream, offset, ingestedCount: ingested.length, duplicates: ingested.filter((x) => x.duplicate).length };
  }

  closeAll() {
    for (const [, entry] of this.peers) entry.client.close();
    this.peers.clear();
  }
}
