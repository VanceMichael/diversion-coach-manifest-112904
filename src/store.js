// 只追加事件存储：所有命令落成不可变事件，状态由回放得到。
// 结算快照同样入卷，保证「后改订单名义不能挪动已发生的共用费用」。

import { appendFile, readFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export class EventStore {
  #file;
  #events = [];

  constructor(file = null) {
    this.#file = file;
  }

  async append(type, payload) {
    const { at, ...rest } = payload;
    const event = Object.freeze({
      seq: this.#events.length + 1,
      type,
      at: at ?? null,
      payload: Object.freeze(rest),
    });
    this.#events.push(event);
    if (this.#file) {
      await mkdir(dirname(this.#file), { recursive: true });
      await appendFile(this.#file, `${JSON.stringify(event)}\n`, 'utf8');
    }
    return event;
  }

  get events() {
    return this.#events;
  }

  async replay() {
    if (!this.#file) return this.#events;
    const raw = await readFile(this.#file, 'utf8');
    this.#events = raw
      .split('\n')
      .filter(Boolean)
      .map(line => Object.freeze(JSON.parse(line)));
    return this.#events;
  }
}
