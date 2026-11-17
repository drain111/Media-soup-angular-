import { IsObject, IsOptional, IsString } from 'class-validator';

export class ConsumeDto {
    @IsString()
    transportId: string;

    @IsString()
    producerId: string;

    /**
     * The client's `device.rtpCapabilities`. mediasoup-client 3.x
     * requires the server to run `router.canConsume({ producerId,
     * rtpCapabilities })` with the consumer-side capabilities before
     * `transport.consume()` will succeed — so it is sent on the wire
     * even though the plan's table omitted it. Optional field here: a
     * client that omits it gets the router's own capabilities as a
     * valid fallback.
     */
    @IsOptional()
    @IsObject()
    rtpCapabilities?: object;
}

export class CanConsumeDto {
    @IsString()
    producerId: string;
}
