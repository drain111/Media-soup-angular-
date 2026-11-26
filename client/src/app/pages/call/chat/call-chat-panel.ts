import {
  Component,
  ElementRef,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { formatTime as formatTimeUtil } from '../../../utils/time-format';
import { CallChatService } from '../../../services/call-chat.service';

/**
 * In-call chat panel: transcript, input, send.
 * The scroll-to-bottom effect lives here (via `viewChild` + `effect` on the
 * message list) — the parent never touches the DOM.
 */
@Component({
  selector: 'app-call-chat-panel',
  standalone: true,
  templateUrl: './call-chat-panel.html',
  styleUrl: './call-chat-panel.css',
})
export class CallChatPanelComponent {
  readonly chat = inject(CallChatService);
  readonly chatInput = signal<string>('');

  /** Re-exposed so the template can call it. */
  readonly formatTime = formatTimeUtil;

  private readonly chatBody = viewChild<ElementRef<HTMLDivElement>>('chatBody');

  constructor() {
    // Pin the transcript to the bottom whenever it grows — new live message,
    // or a fresh join/re-join ack that re-seeds history. An `effect` fires
    // after each render pass in which the tracked signal changed, so this
    // runs post-render for every message-list mutation (and also catches the
    // first render).
    effect(() => {
      const count = this.chat.messages().length;
      if (!count) return;
      const el = this.chatBody()?.nativeElement;
      if (el) {
        // The render that appended the row is complete by the time the
        // effect runs, so scrollHeight already includes the new bubble.
        el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
      }
    });
  }

  onChatInput(event: Event): void {
    this.chatInput.set((event.target as HTMLInputElement).value.slice(0, 500));
  }

  sendChat(event: Event): void {
    event.preventDefault();
    const draft = this.chatInput().trim();
    if (!draft) return;
    this.chat.send(draft);
    this.chatInput.set('');
  }
}
