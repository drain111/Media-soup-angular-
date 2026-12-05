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

  /** The peer's loginKey — admin commands (mute/kick) target this, not the socket id. */
  loginKey?: string;

  constructor(user: string, name: string, loginKey?: string) {
    this.id = user;
    this.name = name;
    this.loginKey = loginKey;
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