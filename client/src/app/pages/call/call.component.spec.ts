import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { ActivatedRoute, provideRouter, RouterOutlet } from '@angular/router';
import { describe, expect, it } from 'vitest';
import { CallComponent } from './call.component';
import { CallAccessService } from '../../services/call-access.service';
import { CallChatService } from '../../services/call-chat.service';
import { CallMediaService } from '../../services/call-media.service';
import { CallService } from '../../services/call.service';
import { AuthProvidersService } from '../../services/auth-providers.service';
import { SocketGatewayService } from '../../services/socket.gateway.service';

/**
 * Smoke test: the call view instantiates with mocked room services and
 * renders its state view (no real socket or server involved).
 */
describe('CallComponent', () => {
  it('instantiates with mocked services and renders the NotLoggedIn view', async () => {
    await TestBed.configureTestingModule({
      imports: [CallComponent, RouterOutlet],
      providers: [
        provideHttpClient(),
        provideRouter([]),
        { provide: ActivatedRoute, useValue: { snapshot: { queryParams: { code: 'TEST123' } } } },
        { provide: AuthProvidersService, useValue: { user: () => null, loading: () => false } },
        {
          provide: CallAccessService,
          useValue: {
            state: () => 'notLoggedIn',
            roomName: () => null,
            check: () => undefined,
            startJoin: () => Promise.resolve({ ok: false, error: 'not allowed' }) as Promise<{ ok: boolean; ack?: unknown; error?: string }>,
          },
        },
        {
          provide: CallService,
          useValue: {
            state: () => 'disconnected',
            errorMsg: () => null,
            rtpCapabilities: () => null,
            leaveRoom: () => undefined,
          },
        },
        { provide: CallMediaService, useValue: { stop: () => undefined, localScreenSharing: () => false } },
        { provide: CallChatService, useValue: { messages: () => [], send: () => undefined } },
        { provide: SocketGatewayService, useValue: {} },
      ],
    }).compileComponents();

    const fixture = TestBed.createComponent(CallComponent);
    await fixture.whenStable();

    const component = fixture.componentInstance;
    expect(component).toBeTruthy();
    const html = fixture.nativeElement as HTMLElement;
    expect(html.querySelector('.error-view')?.textContent).toContain('Authentication Required');
  });
});
