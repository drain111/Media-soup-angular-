import { IsBoolean, IsEnum, IsObject, IsOptional, IsString } from 'class-validator';

export class NewProducerDto {
    @IsString()
    producerId: string;

    @IsString()
    producerSocketId: string;

    @IsEnum(['audio', 'video'])
    kind: 'audio' | 'video';

    @IsObject()
    rtpParameters: object;

    @IsOptional()
    @IsObject()
    appData?: object;
}

export class PauseStateDto {
    @IsString()
    producerId: string;

    @IsString()
    producerSocketId: string;

    @IsEnum(['audio', 'video'])
    kind: 'audio' | 'video';

    @IsBoolean()
    paused: boolean;
}
