import { TestBed } from '@angular/core/testing';
import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Angular 22: `effect()` (and `computed()`) run *after* the microtask queue
 * drains — they are scheduled as separate `Promise.then` callbacks. Unit
 * tests therefore need to await a microtask after synchronously changing a
 * signal to let dependent effects apply (see Angular issue #59300/#64269).
 */
const tick = () => new Promise((r) => setTimeout(r, 0));
import { CallChatService } from './call-chat.service';
import { CallService } from './call.service';
import { SocketGatewayService } from './socket.gateway.service';
import { ChatMessage } from '../models/call.model';

/**
 * Unit tests for `CallChatService`:
 *  - the de-dupe-by-id behaviour of the transcript,
 *  - the sanitisation applied to incoming messages,
 *  - the send path (mocked gateway).
 *
 * Both dependencies (CallService and SocketGatewayService) are mocked so
 * the tests never touch a real socket.
 */
describe('CallChatService', () => {
  let chat: CallChatService;

  const myId = 'me';

  const history: ChatMessage[] = [];

  function msg(id: string, text: string, authorId: string = 'other', authorName: string = 'Bob'): ChatMessage {
    return { id, authorId, name: authorName, text, ts: 1_700_000_000_000 };
  }

  const chatMessageSubs: Array<(m: ChatMessage) => void> = [];

  const call = {
    chat: () => history,
    chatMessage: {
      subscribe: (fn: (m: ChatMessage) => void) => {
        chatMessageSubs.push(fn);
        return { unsubscribe: () => {} };
      },
    },
    myId: () => myId,
  };

  let gateway: { sendChat: (v: unknown) => Promise<ChatMessage> };

  beforeEach(() => {
    history.length = 0;
    chatMessageSubs.length = 0;
    gateway = {
      sendChat: vi.fn().mockImplementation((v) => {
        const text = (v as { text: string }).text;
        return Promise.resolve({ id: 'ack-' + text, authorId: myId, name: 'Me', text, ts: 1_700_000_000_001 });
      }),
    };

    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        CallChatService,
        { provide: CallService, useValue: call },
        { provide: SocketGatewayService, useValue: gateway },
      ],
    });
    chat = TestBed.inject(CallChatService);
  });

  /** Call the private `append` (kept private on the service). */
  function append(m: unknown): void {
    const fn = (chat as unknown as { append: (m: unknown) => void }).append;
    fn.call(chat, m);
  }

  it('normalises malformed messages (drops id-less / empty-text)', () => {
    expect(() => append(undefined)).not.toThrow();
    expect(chat.messages().length).toBe(0);
    append({});
    expect(chat.messages().length).toBe(0);
    append({ id: 'x', text: '   ' });
    expect(chat.messages().length).toBe(0);
  });

  it('deduplicates by id (keeps first, drops same-id re-sends)', () => {
    append(msg('1', 'hello'));
    append(msg('1', 'hello-duplicate'));
    append(msg('2', 'world'));
    expect(chat.messages().length).toBe(2);
    expect(chat.messages().map((m) => m.id)).toEqual(['1', '2']);
    expect(chat.messages()[0].text).toBe('hello');
  });

  it('caps the transcript at 500 entries and keeps the latest', () => {
    for (let i = 0; i < 510; i++) append(msg('k-' + i, 'n' + i));
    expect(chat.messages().length).toBe(500);
    // After the cap kicks in, the oldest are dropped and the newest kept.
    expect(chat.messages().at(0)?.id).toBe('k-10');
    expect(chat.messages().at(-1)?.id).toBe('k-509');
  });

  it('send() posts a cleaned message and adds the ack (de-duped)', async () => {
    chat.send('  hello world  ');
    expect(gateway.sendChat).toHaveBeenCalledTimes(1);
    expect(gateway.sendChat).toHaveBeenCalledWith({ text: 'hello world' });
    await tick();
    // The ack returned by the gateway was appended once.
    expect(chat.messages().filter((m) => m.text === 'hello world').length).toBe(1);
    // And the same ack arriving again via the live broadcast does not duplicate.
    append({ id: 'ack-hello world', authorId: myId, name: 'Me', text: 'hello world', ts: 0 });
    expect(chat.messages().filter((m) => m.text === 'hello world').length).toBe(1);
  });

  it('isMine() matches the gateway authorId', () => {
    expect(chat.isMine({ authorId: myId, id: '', name: '', text: '', ts: 0 })).toBe(true);
    expect(chat.isMine({ authorId: 'other', id: '', name: '', text: '', ts: 0 })).toBe(false);
  });

  it('live broadcasts are appended and de-duped (even when history re-seeds)', async () => {
    // A live message from another participant.
    const inbound = msg('live-1', 'hi there', 'other', 'Bob');
    chatMessageSubs.forEach((fn) => fn(inbound));
    expect(chat.messages().length).toBe(1);

    // The same id arriving again (replay) does not duplicate.
    chatMessageSubs.forEach((fn) => fn(inbound));
    expect(chat.messages().length).toBe(1);

    // A rejoin ack that re-seeds history must keep the live message
    // instead of wiping it.
    history.push(msg('live-1', 'hi there', 'other', 'Bob')); // rejoin ack contains the live message
    history.push(msg('hist-1', 'earlier')); // plus one earlier history entry
    chatMessageSubs.forEach((fn) => fn(msg('live-2', 'after seed', 'other', 'Bob')));
    await tick(); // let the history-seed effect (microtask-scheduled) apply
    const ids = chat.messages().map((m) => m.id);
    expect(ids).toContain('hist-1');
    expect(ids).toContain('live-1');
    expect(ids).toContain('live-2');
    expect(ids.filter((id) => id === 'live-1').length).toBe(1);
  });
});
