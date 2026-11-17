import { IsEnum, IsObject, IsString } from 'class-validator';

export class CreateTransportDto {
    @IsEnum(['send', 'recv'])
    direction: 'send' | 'recv';
}

/**
 * mediasoup-client 3.x fires a `connect` event before `produce`/`consume`
 * and blocks until it gets a callback. The client's DTLS parameters
 * (`role` + `fingerprints`) are the only thing the server needs to run
 * `transport.connect({ dtlsParameters })`, which is the whole handshake
 * (per the referenced mganeko/mediasoup_v3_example sample). Both the
 * send and the recv transport require it — the `transportId` identifies
 * which one in the registry.
 */
export class ConnectTransportDto {
    @IsString()
    transportId: string;

    @IsObject()
    dtlsParameters: unknown;
}
