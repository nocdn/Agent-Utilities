/**
 * Tools that run on the user's Mac through the Agent Utilities menu bar app: Apple Notes (read and write)
 * and Messages (iMessage/SMS/RCS history, read-only). The server validates arguments before they reach the Mac.
 */

type Field = {
  type: "string" | "integer" | "boolean" | "array";
  description?: string;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  items?: Record<string, unknown>;
  maxItems?: number;
};
type Fields = Record<string, Field>;
interface Command {
  name: string;
  title: string;
  description: string;
  fields: Fields;
  required: string[];
  readOnly: boolean;
  destructive: boolean;
}

const str = (description: string): Field => ({ type: "string", description });
const choices = (description: string, ...options: string[]): Field => ({ type: "string", enum: options, description });
const integer = (description: string, minimum: number, maximum?: number): Field => ({ type: "integer", minimum, maximum, description });
const bool = (description: string): Field => ({ type: "boolean", description });
const page = (fallback: number, max: number) => ({
  limit: integer(`Maximum results (default ${fallback}, max ${max}).`, 1, max),
  offset: integer("Skip this many results; pass next_offset from the previous call to page.", 0),
});
const date = (what: string) => str(`${what}: ISO 8601 date or date-time, e.g. '2026-12-01' (local midnight) or '2026-12-01T09:00:00+00:00'.`);

// MARK: Notes

const noteId = str("Note id from list_notes or search_notes.");
const folder = str("Folder id, 'Parent/Child' path or name (case-insensitive).");
const account = str("Account name or id, e.g. 'iCloud' or 'On My Mac'.");
const noteFilters = {
  account,
  folder: str("Only notes in this folder (id, path or name). Subfolders are included unless include_subfolders is false."),
  include_subfolders: bool("With folder: include its subfolders (default true)."),
  include_recently_deleted: bool("Include notes in Recently Deleted (default false)."),
  shared: bool("Only notes shared with others (true) or not shared (false)."),
  locked: bool("Only password-locked (true) or unlocked (false) notes. Locked notes' contents can't be read."),
  created_after: date("Created at or after"),
  created_before: date("Created before"),
  modified_after: date("Modified at or after"),
  modified_before: date("Modified before"),
  snippet_length: integer("Characters of body text to include per note (default 120 for list_notes, 0 for search_notes; 0 = none).", 0, 2000),
};
const sorts = ["modified_desc", "modified_asc", "created_desc", "created_asc", "title_asc", "title_desc"];
const format = choices(
  "Format of body. markdown (default): # headings, **bold**, *italic*, ~~strike~~, `code`, [links](url), - lists, 1. numbered lists, - [ ] checklists, > quotes, ``` code blocks and | tables | are converted to Notes formatting. html: Notes HTML (<div>, <h1>-<h3>, <b>, <i>, <u>, <strike>, <tt>, <ul>/<ol>/<li>, <a>, <table>). text: plain text.",
  "markdown", "html", "text",
);

// MARK: Messages

const chat = {
  chat_id: integer("Conversation id from list_chats or a message's chat_id.", 1),
  chat: str("Conversation by group name, or a participant's contact name, phone number or email (picks their most recent one-to-one conversation)."),
};
const messageFilters = {
  ...chat,
  from: str("Only messages from this sender: a contact name, phone number or email, or 'me' for the user's own messages."),
  direction: choices("Default any.", "sent", "received", "any"),
  after: date("At or after"),
  before: date("Before"),
  service: choices("Default any.", "iMessage", "SMS", "RCS", "any"),
  is_group: bool("Only group conversations (true) or one-to-one conversations (false)."),
  is_read: bool("Only read (true) or unread (false) received messages."),
  has_attachments: bool("Only messages with (true) or without (false) attachments."),
  attachment_type: choices("Only messages with this kind of attachment.", "image", "video", "audio", "document", "other"),
  include_reactions: bool("Include tapbacks as separate messages (default false; reactions are always summarised on the message they react to)."),
  include_system: bool("Include conversation events such as renames and people joining or leaving (default false)."),
};

const command = (
  name: string,
  title: string,
  description: string,
  fields: Fields,
  options: { required?: string[]; readOnly?: boolean; destructive?: boolean } = {},
): Command => ({
  name,
  title,
  description,
  fields,
  required: options.required ?? [],
  readOnly: options.readOnly ?? true,
  destructive: options.destructive ?? false,
});

export const macCommands = [
  command("list_note_folders", "List note folders",
    "Lists Apple Notes accounts (with the default account and each account's default folder) and every folder on the user's Mac, including nested folders as 'Parent/Child' paths, with ids and note counts. Notes sync with the user's iPhone via iCloud.",
    { account }),
  command("list_notes", "List notes",
    "Lists notes from Apple Notes on the user's Mac, most recently modified first by default. Filter by folder, account, created/modified dates, shared or locked state. Each note has its id, title, folder path, account, dates, flags and a short snippet. Use search_notes to find notes by content and get_note to read one in full.",
    { ...noteFilters, sort: choices("Default modified_desc.", ...sorts), ...page(50, 1000) }),
  command("search_notes", "Search notes",
    "Full-text search across Apple Notes titles and bodies on the user's Mac. Ranked by relevance (title matches first) with excerpts around the matches. Supports all-words (default; \"quoted phrases\" stay together), any-word, exact-phrase and regular-expression matching, case sensitivity, and every list_notes filter. Locked notes are matched by title only.",
    {
      query: str("What to find."),
      match: choices("How to match query (default all_words).", "all_words", "any_word", "phrase", "regex"),
      search_in: choices("Default title_and_body.", "title_and_body", "title", "body"),
      case_sensitive: bool("Default false."),
      excerpts: integer("Excerpts around matches per note (default 3).", 0, 20),
      ...noteFilters,
      sort: choices("Default relevance.", "relevance", ...sorts),
      ...page(25, 500),
    },
    { required: ["query"] }),
  command("get_note", "Get note",
    "Reads notes in full: title, body (Markdown by default, or HTML or plain text), folder path, account, dates, shared/locked flags, attachments, and word and character counts. Pass id, several ids, or an exact title.",
    {
      id: noteId,
      ids: { type: "array", items: { type: "string" }, maxItems: 50, description: "Several note ids at once." },
      title: str("Exact note title (case-insensitive). If several notes share it, they are listed so you can pick an id."),
      format: choices("Body format (default markdown).", "markdown", "html", "text"),
      max_chars: integer("Truncate each body to this many characters (default 100000).", 100),
    }),
  command("create_note", "Create note",
    "Creates a note in Apple Notes on the user's Mac (syncs to their iPhone). The title becomes the first line as a heading; the body is Markdown by default. Goes into the given folder, or the default account's default folder.",
    {
      title: str("Title (first line). If omitted, the first line of the body is the title."),
      body: str("Note contents."),
      format,
      folder: str("Folder id, path or name. Defaults to the account's default folder."),
      account: str("Account to create the note in, if not the default."),
      create_folder: bool("Create the folder (and any missing parents in a 'Parent/Child' path) if it doesn't exist (default false)."),
      show: bool("Also open the new note in Notes on the Mac (default false)."),
    },
    { required: ["body"], readOnly: false }),
  command("update_note", "Update note",
    "Changes a note: append (default), prepend or replace its body; apply exact find-and-replace edits that leave the rest of the note and its formatting untouched; and/or change its title. Prepend keeps the title line first; replace keeps the current title unless you pass title or start the body with a '# ' heading. Locked notes can't be changed, and notes with attachments only allow a title change (rewriting them would drop the attachments).",
    {
      id: noteId,
      title: str("New title."),
      body: str("Content to add or replace with."),
      format,
      mode: choices("What to do with body (default append).", "append", "prepend", "replace"),
      edits: {
        type: "array",
        maxItems: 100,
        description: "Find-and-replace edits, applied in order. Each find must exist in the note's text (within one formatting run).",
        items: {
          type: "object",
          properties: {
            find: { type: "string", description: "Exact text to find." },
            replace: { type: "string", description: "Replacement text (empty to delete)." },
            all: { type: "boolean", description: "Replace every occurrence (default first only)." },
          },
          required: ["find", "replace"],
          additionalProperties: false,
        },
      },
      expected_modified: str("Optional safety check: the note's modified value from when you read it. If it changed since, nothing is written (error code conflict)."),
    },
    { required: ["id"], readOnly: false }),
  command("move_note", "Move note", "Moves a note to another folder, which can be in another account.",
    { id: noteId, folder, account: str("Destination account, if the folder name exists in several."), create_folder: bool("Create the folder if it doesn't exist (default false).") },
    { required: ["id", "folder"], readOnly: false }),
  command("delete_note", "Delete note",
    "Deletes a note. It goes to Recently Deleted, where the user can recover it for 30 days; a note already in Recently Deleted is removed permanently. Confirm with the user first.",
    { id: noteId }, { required: ["id"], readOnly: false, destructive: true }),
  command("create_note_folder", "Create note folder", "Creates a folder in Apple Notes, optionally inside another folder.",
    { name: str("Folder name."), account, parent: str("Parent folder id, path or name, for a subfolder.") },
    { required: ["name"], readOnly: false }),
  command("rename_note_folder", "Rename note folder", "Renames a folder in Apple Notes.",
    { folder, account, name: str("New name.") }, { required: ["folder", "name"], readOnly: false }),
  command("delete_note_folder", "Delete note folder",
    "Deletes a folder. Refuses folders that still contain notes or subfolders unless include_notes is true; their notes then go to Recently Deleted (recoverable for 30 days). Confirm with the user first.",
    { folder, account, include_notes: bool("Also delete the notes and subfolders inside (default false).") },
    { required: ["folder"], readOnly: false, destructive: true }),
  command("show_note", "Show note", "Opens a note (or a folder) in the Notes app on the user's Mac and brings Notes to the front, e.g. so the user can look at something you prepared.",
    { id: noteId, folder: str("Or a folder to show (id, path or name)."), account }),

  command("list_chats", "List conversations",
    "Lists the user's Messages conversations (iMessage, SMS, RCS; synced to their Mac), most recently active first, with chat_id, name, participants resolved to contact names, service, whether it's a group, message and unread counts, and the last message. Read-only.",
    {
      query: str("Match the conversation name or any participant's contact name, phone number or email."),
      service: messageFilters.service,
      is_group: messageFilters.is_group,
      unread_only: bool("Only conversations with unread messages."),
      active_after: date("Only conversations with a message at or after"),
      active_before: date("Only conversations whose last message is before"),
      include_empty: bool("Include conversations without messages (default false)."),
      ...page(30, 500),
    }),
  command("search_messages", "Search messages",
    "Searches the user's whole Messages history on their Mac. Combine an optional text query (all words by default; \"quoted phrases\", any word, exact phrase or regex) with filters for conversation, sender (contact name, number, email or 'me'), direction, dates, service, group chats, attachments and read state. Results include text, sender name, conversation, date, attachments with file paths, reactions, replies, edits and unsends, and optionally surrounding messages. Read-only.",
    {
      query: str("Text to find. Leave it out to filter by the other criteria only."),
      match: choices("How to match query (default all_words).", "all_words", "any_word", "phrase", "regex"),
      case_sensitive: bool("Default false (also ignores accents)."),
      ...messageFilters,
      context: integer("Also return this many messages before and after each result from the same conversation (default 0).", 0, 20),
      sort: choices("Default newest.", "newest", "oldest"),
      ...page(50, 1000),
    }),
  command("get_chat_messages", "Read conversation",
    "Reads a conversation as a transcript, oldest to newest: the latest messages by default. Page back with before_id (the first message's id) or forward with after_id, jump to a message with around_id, or use dates. Read-only.",
    {
      ...chat,
      before: date("Messages before"),
      after: date("Messages at or after"),
      before_id: integer("Messages older than this message id.", 1),
      after_id: integer("Messages newer than this message id.", 1),
      around_id: integer("Messages centred on this message id.", 1),
      from: messageFilters.from,
      include_reactions: messageFilters.include_reactions,
      include_system: messageFilters.include_system,
      limit: integer("Maximum messages (default 50, max 1000).", 1, 1000),
    }),
  command("get_message", "Get message",
    "Returns one message by id or guid with full details, optionally with surrounding messages and its reply thread. Read-only.",
    {
      id: integer("Message id.", 1),
      guid: str("Or the message guid."),
      context: integer("Messages before and after it to include (default 0).", 0, 50),
      include_thread: bool("Include the other messages in its reply thread (default false)."),
    }),
  command("list_message_attachments", "List message attachments",
    "Lists photos, videos, voice messages, documents and other files sent or received in Messages, newest first, with name, type, size, date, sender, conversation and the file's path on the Mac (downloaded tells whether it's stored locally). Read-only.",
    {
      ...chat,
      from: messageFilters.from,
      direction: messageFilters.direction,
      after: date("At or after"),
      before: date("Before"),
      type: choices("Default any.", "image", "video", "audio", "document", "other", "any"),
      filename: str("Text the file name must contain."),
      include_stickers: bool("Default false."),
      ...page(50, 1000),
    }),
  command("get_unread_messages", "Get unread messages",
    "Returns received messages the Mac hasn't seen read, grouped by conversation, newest first. Read-only.",
    { ...chat, since: date("Only unread messages at or after"), limit: integer("Maximum messages (default 100, max 1000).", 1, 1000) }),
  command("get_message_stats", "Message statistics",
    "Counts messages sent and received, grouped by contact, conversation, day, week, month, year, weekday, hour or service, over any range and with the search_messages filters (except query). For questions like 'who do I text most' or 'how much did we talk last month'. Read-only.",
    {
      group_by: choices("Default contact.", "contact", "chat", "day", "week", "month", "year", "weekday", "hour", "service", "none"),
      ...messageFilters,
      ...page(50, 1000),
    }),
];

export const macCommandNames = new Set(macCommands.map((c) => c.name));

function invalidValue(key: string, field: Field, value: unknown): string | undefined {
  switch (field.type) {
    case "integer":
      if (typeof value !== "number" || !Number.isSafeInteger(value)) return `${key} must be a whole number.`;
      if (value < (field.minimum ?? -Infinity) || value > (field.maximum ?? Infinity))
        return `${key} must be between ${field.minimum ?? "-∞"} and ${field.maximum ?? "∞"}.`;
      return;
    case "array":
      if (!Array.isArray(value)) return `${key} must be an array.`;
      if (field.maxItems && value.length > field.maxItems) return `${key} can have at most ${field.maxItems} items.`;
      if ((field.items as any)?.type === "string" && value.some((v) => typeof v !== "string")) return `${key} must contain strings.`;
      if ((field.items as any)?.type === "object") {
        const props = (field.items as any).properties as Record<string, { type: string }>;
        for (const item of value) {
          if (!item || typeof item !== "object" || Array.isArray(item)) return `Each ${key} entry must be an object.`;
          for (const required of (field.items as any).required ?? []) if (!(required in item)) return `Each ${key} entry needs ${required}.`;
          for (const [k, v] of Object.entries(item)) {
            if (!props[k]) return `Unknown field in ${key}: ${k}.`;
            if (typeof v !== props[k].type) return `${key}.${k} must be a ${props[k].type}.`;
          }
        }
      }
      return;
    default:
      if (typeof value !== field.type) return `${key} must be a ${field.type}.`;
      if (field.enum && !field.enum.includes(value as string)) return `${key} must be one of: ${field.enum.join(", ")}.`;
  }
}

export function validateMacArgs(name: string, args: Record<string, unknown>): string | undefined {
  const spec = macCommands.find((c) => c.name === name);
  if (!spec) return;
  for (const key of spec.required) if (!(key in args)) return `Missing ${key}.`;
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    const field = Object.hasOwn(spec.fields, key) ? spec.fields[key] : undefined;
    if (!field) return `Unknown field: ${key}. Allowed: ${Object.keys(spec.fields).join(", ")}.`;
    const problem = invalidValue(key, field, value);
    if (problem) return problem;
  }
}
