export type Channel = 'email' | 'telegram' | 'teams' | 'local';

export interface Attachment { /** file number once registered, e.g. F0012 */ id?: string; filename: string; mime: string; size: number; /** path under the inbox directory once stored */ path?: string; data?: Buffer }

/** One message from a person, normalized across channels. */
export interface Inbound {
  channel: Channel;
  /** channel-unique id, used to drop duplicates (webhook redelivery, IMAP re-reads, Telegram retries) */
  messageId: string;
  /** who sent it on that channel: email address, Telegram user id, Teams (Entra) user object id */
  senderKey: string;
  /** false when the channel could not confirm the sender really is `senderKey` (e.g. email failing DMARC) */
  senderVerified: boolean;
  senderLabel?: string;
  text: string;
  subject?: string;
  attachments: Attachment[];
  receivedAt: string;
  /** opaque handle the channel needs to reply (chat id, conversation reference, message headers) */
  replyRef: unknown;
}

/** A file Tina sends to a person: a corrected document, for example. */
export interface OutFile { filename: string; mime: string; data: Buffer }
export interface Outbound { text: string; subject?: string; attachments?: OutFile[] }

export interface ChannelAdapter {
  name: Channel;
  send(to: Inbound, msg: Outbound): Promise<void>;
  /** start a message to a known address on this channel (email address, Telegram chat id, Teams user object id) */
  push?(address: string, msg: Outbound): Promise<void>;
  /** best-effort "Tina is typing" signal */
  typing?(to: Inbound): Promise<void>;
}
