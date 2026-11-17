import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class RoomJoinData {
  //Doing this just to keep form with the other dto.
  //i build this dtos and therefore I'm not passing them through a valdiationPipe, not needed.
  @IsString()
  @IsNotEmpty()
  id: string;

  @IsString()
  @IsNotEmpty()
  name: string;

  constructor(user: string, name: string) {
    this.id = user;
    this.name = name;
  }
}

/** What the client sends to `joinRoom`. */
export class JoinRoomDto {
  @IsString()
  @IsNotEmpty()
  code: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  displayName: string;
}