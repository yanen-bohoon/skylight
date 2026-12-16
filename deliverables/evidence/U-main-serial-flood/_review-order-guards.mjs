#!/usr/bin/env node
/**
 * Review-only probe: are the "flush pending lines first" guards load-bearing,
 * and does removing them duplicate or reorder lines for a subscriber?
 *
 * Run: node scripts/_review-order-guards.mjs
 */
import { SerialSession } from '../host/serial-session.js';

class ProbeTransport {
  constructor() { this.listeners = new Set(); }
  onData(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  onError() { return () => {}; }
  onClose() { return () => {}; }
  async open() {}
  async close() {}
  async write() { return { bytesWritten: 0 }; }
  setSignals() {}
  emit(text) { for (const listener of [...this.listeners]) listener(Buffer.from(text)); }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// 1. A late subscriber must not receive the snapshot's lines again as a data frame.
{
  const transport = new ProbeTransport();
  const session = new SerialSession({ id: 'probe-1', path: 'COM90', baudRate: 115200, transport });
  await session.open();
  const early = [];
  const stopEarly = session.subscribe(frame => early.push(frame));
  transport.emit('queued-line\r\n'); // held in the coalescing queue, not flushed
  const late = [];
  const stopLate = session.subscribe(frame => late.push(frame));
  await sleep(80);

  const lateTexts = late.flatMap(frame => (frame.type === 'data' ? frame.lines.map(line => line.text)
    : frame.type === 'snapshot' ? frame.lines.map(line => line.text) : []));
  console.log(JSON.stringify({
    check: 'late-subscriber-duplicates',
    queuedLineOccurrences: lateTexts.filter(text => text === 'queued-line').length,
    lateFrames: late.map(frame => frame.type),
    earlyDataFrames: early.filter(frame => frame.type === 'data').length,
  }));

  stopEarly();
  stopLate();
  await session.close();
}

// 2. A TX line must not overtake the RX lines that arrived before it.
{
  const transport = new ProbeTransport();
  const session = new SerialSession({ id: 'probe-2', path: 'COM91', baudRate: 115200, transport });
  await session.open();
  const frames = [];
  const stop = session.subscribe(frame => frames.push(frame));
  transport.emit('rx-before-tx\r\n');
  await session.write('TX\r\n');
  await sleep(80);
  const texts = frames
    .filter(frame => frame.type === 'data')
    .flatMap(frame => frame.lines.map(line => line.text));
  console.log(JSON.stringify({
    check: 'tx-order',
    dataLineOrder: texts,
    rxBeforeTx: texts.indexOf('rx-before-tx') < texts.indexOf('TX') && texts.indexOf('rx-before-tx') >= 0,
  }));
  stop();
  await session.close();
}
