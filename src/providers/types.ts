export interface Folder {
  id: string;
  name: string;
  unreadCount?: number;
}

export interface MessageSummary {
  id: string;
  from: string | null;
  to: string | null;
  subject: string | null;
  date: string | null; // ISO 8601
  snippet: string | null;
  unread: boolean;
  hasAttachments: boolean;
  /** RFC822 Message-ID header, when the listing exposes it (used to filter
   *  warmup traffic out of listings). */
  messageId: string | null;
  /** Provider conversation id (Gmail threadId, Graph conversationId). */
  threadId?: string | null;
  /** In-Reply-To header; Gmail only (Graph listings do not expose it). */
  inReplyTo?: string | null;
  fromAddress?: { address: string; name: string | null } | null;
}

/** Where a message sits, in provider-neutral words. */
export type MessageFolder = 'inbox' | 'sent' | 'spam' | 'trash' | 'drafts' | 'archive' | 'other';

export interface MessageMeta {
  threadId: string | null;
  folder: MessageFolder | null;
}

/** A message found by its RFC822 Message-ID. */
export interface MessageRef {
  id: string;
  threadId: string | null;
}

export interface SendRawOptions {
  /** Gmail: file the send into this thread (Graph threads on headers alone). */
  threadId?: string | null;
}

export interface SendRawResult {
  /** The provider's message id, when it reports one (Graph does not). */
  id: string | null;
  threadId: string | null;
}

/** Folders the poller follows: the inbox always, Spam / Junk for `message.received`, Sent for `message.outbound`. */
export type PollFolder = 'INBOX' | 'Spam' | 'Sent';

/** Where a message sits inside the recipient's mailbox beyond the folder:
 *  Gmail's inbox categories, Outlook's Focused/Other split, importance. */
export interface MessagePlacement {
  category: 'primary' | 'promotions' | 'social' | 'updates' | 'forums' | 'other' | null;
  important: boolean;
  inSpam: boolean;
}

export interface ListMessagesOptions {
  folder?: string;
  pageToken?: string;
  query?: string;
  limit?: number;
}

export interface ListMessagesResult {
  messages: MessageSummary[];
  nextPageToken: string | null;
}

export interface PollResult {
  newMessageIds: string[];
  nextCursor: string;
}

// Folders the IMAP facade exposes as provider-backed (warmup needs Spam).
export type CanonicalFolder = 'INBOX' | 'Spam' | 'Sent';
export const PROVIDER_FOLDERS: CanonicalFolder[] = ['INBOX', 'Spam', 'Sent'];

// Both providers speak raw RFC822 MIME on the send path; reads are normalized
// into the shapes above. All methods take an accountId and resolve tokens via
// the shared token store.
export interface ProviderProfile {
  displayName: string | null;
  firstName: string | null;
  lastName: string | null;
}

export interface Provider {
  /** Largest raw MIME message the provider's send path accepts, in bytes. */
  readonly maxRawSize: number;
  /** Send a raw MIME message; returns the provider's message and thread ids
   *  when it reports them. */
  sendRaw(accountId: string, raw: Buffer, opts?: SendRawOptions): Promise<SendRawResult>;
  listFolders(accountId: string): Promise<Folder[]>;
  listMessages(accountId: string, opts: ListMessagesOptions): Promise<ListMessagesResult>;
  /** Fetch the full raw RFC822 source of a message. */
  getMessageRaw(accountId: string, messageId: string): Promise<Buffer>;
  /** Anchor a cursor at "now" for incremental polling of a folder (default INBOX). */
  initCursor(accountId: string, folder?: PollFolder): Promise<string>;
  /** Return messages added to the folder (default INBOX) since the cursor,
   *  plus the advanced cursor. */
  pollChanges(accountId: string, cursor: string, folder?: PollFolder): Promise<PollResult>;
  /** Any message of this mailbox (every folder, spam and trash included)
   *  carrying the given RFC822 Message-ID, or null. */
  findMessageByRfcId(accountId: string, rfcMessageId: string): Promise<MessageRef | null>;
  /** Conversation id and folder of one message. */
  getMessageMeta(accountId: string, messageId: string): Promise<MessageMeta>;
  /** Message ids of a conversation, oldest first, at most `limit`. */
  listThreadMessageIds(accountId: string, threadId: string, limit: number): Promise<string[]>;
  /** Whether the granted OAuth scopes permit upstream writes (move/flags). */
  supportsWrite(grantedScopes: string): boolean;
  /** The mailbox owner's name as the provider has it (send-as name on Gmail,
   *  the directory entry on Microsoft). Fields are null when unknown. */
  fetchProfile(accountId: string): Promise<ProviderProfile>;
  /** The provider id of a message this mailbox already sent carrying the given
   *  RFC822 Message-ID (brackets included), or null if none — used to avoid
   *  re-sending a job that may have gone out before a crash. */
  findSentMessageId(accountId: string, messageId: string): Promise<string | null>;
  /** Newest message ids in a canonical folder (up to limit). */
  listMessageIds(accountId: string, folder: CanonicalFolder, limit: number): Promise<string[]>;
  /**
   * Move a message between canonical folders upstream. Returns the message's
   * new provider id when the provider reassigns ids on move (Graph does),
   * otherwise null.
   */
  moveMessage(
    accountId: string,
    messageId: string,
    from: CanonicalFolder,
    to: CanonicalFolder,
  ): Promise<string | null>;
  /** Set read/starred state upstream. */
  setMessageFlags(
    accountId: string,
    messageId: string,
    flags: { seen?: boolean; flagged?: boolean },
  ): Promise<void>;

  // --- warmup engagement: the things a person's mail client does ---

  /** Category / importance / spam status of a message. */
  getMessagePlacement(accountId: string, messageId: string): Promise<MessagePlacement>;
  /** Gmail: IMPORTANT label. Graph: importance = high. */
  setImportant(accountId: string, messageId: string, important: boolean): Promise<void>;
  /** Gmail: Promotions/Social/Updates → Primary. Graph: Other → Focused. */
  fixCategory(accountId: string, messageId: string): Promise<void>;
  /** Remove from the inbox without deleting. Returns the new id when the
   *  provider reassigns ids on move (Graph), else null. */
  archiveMessage(accountId: string, messageId: string): Promise<string | null>;
  /** Move into a user-visible label/folder by name, creating it if needed.
   *  Returns the new id when reassigned. */
  moveToNamedFolder(accountId: string, messageId: string, name: string): Promise<string | null>;
  /** Trash (recoverable delete). Returns the new id when reassigned. */
  trashMessage(accountId: string, messageId: string): Promise<string | null>;
}
