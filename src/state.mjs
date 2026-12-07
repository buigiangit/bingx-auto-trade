import { randomUUID } from 'node:crypto';
import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { platform } from 'node:process';

function syncDirectory(directory) {
  // On Windows Node cannot open a directory handle for fsync.
  if (platform === 'win32') return;
  const fd = openSync(directory, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export class StateFile {
  #path;
  #lock;
  #locked = false;

  constructor(path) {
    const absolute = resolve(path);
    mkdirSync(dirname(absolute), { recursive: true, mode: 0o700 });
    this.#path = join(realpathSync(dirname(absolute)), basename(absolute));
    this.#lock = `${this.#path}.lock`;
    let fd;
    try {
      fd = openSync(this.#lock, 'wx', 0o600);
    } catch (error) {
      if (error.code === 'EEXIST') {
        throw new Error(`Tệp trạng thái đang khóa: ${this.#lock}. Kiểm tra tiến trình giữ khóa.`);
      }
      throw error;
    }
    this.#locked = true;
    try {
      try {
        writeFileSync(fd, `${process.pid}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      syncDirectory(dirname(this.#path));
    } catch (error) {
      this.close();
      throw error;
    }
  }

  static read(path) {
    let raw;
    try {
      if (!lstatSync(path).isFile()) throw new Error('Tệp trạng thái phải là tệp thông thường.');
      raw = readFileSync(path, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    try {
      const value = JSON.parse(raw);
      if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error();
      return value;
    } catch {
      throw new Error(`Tệp trạng thái JSON không hợp lệ: ${path}`);
    }
  }

  read() {
    return StateFile.read(this.#path);
  }

  write(state) {
    if (!this.#locked) throw new Error('Tệp trạng thái đã đóng.');
    const temporary = `${this.#path}.${randomUUID()}.tmp`;
    const encoded = `${JSON.stringify(state)}\n`;
    try {
      const fd = openSync(temporary, 'wx', 0o600);
      try {
        writeFileSync(fd, encoded, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, this.#path);
      syncDirectory(dirname(this.#path));
    } finally {
      try {
        unlinkSync(temporary);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }

  close() {
    if (!this.#locked) return;
    unlinkSync(this.#lock);
    this.#locked = false;
    syncDirectory(dirname(this.#path));
  }
}
