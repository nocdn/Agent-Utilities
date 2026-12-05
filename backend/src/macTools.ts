type Field = {type: "string" | "integer" | "boolean"; description?: string; enum?: string[]; minimum?: number; maximum?: number};
type Fields = Record<string, Field>;
interface Command {
  name: string;
  description: string;
  fields: Fields;
  required: string[];
  readOnly: boolean;
  destructive: boolean;
}

const str = (description: string): Field => ({type: "string", description});
const choices = (...options: string[]): Field => ({type: "string", enum: options});
const integer = (minimum: number, maximum?: number): Field => ({type: "integer", minimum, maximum});
const bool: Field = {type: "boolean"};
const page = {limit: integer(1, 500), offset: integer(0)};
const folder = str("Folder ID, full path or unambiguous name.");
const account = str("Account ID or name.");
const id = str("Persistent Notes ID.");
const date = str("ISO 8601 date or timestamp with offset.");
const notes = {account, folder, include_subfolders: bool, shared: bool, locked: bool,
  created_after: date, created_before: date, modified_after: date, modified_before: date,
  sort: choices("modified_desc", "modified_asc", "created_desc", "created_asc", "title_asc", "title_desc"), ...page};
const format = choices("text", "html");
const chat = {chat_id: integer(1)};
const messages = {...chat, from: str("Sender phone number or email (substring)."), direction: choices("sent", "received"),
  after: date, before: date, service: choices("iMessage","SMS","RCS"), is_group: bool, is_read: bool, has_attachments: bool};
const command = (name: string, description: string, fields: Fields, required: string[] = [], readOnly = true, destructive = false): Command =>
  ({name, description, fields, required, readOnly, destructive});

export const macCommands = [
  command("list_note_folders", "List Notes folders with IDs, account and nested paths.", {account}),
  command("list_notes", "List note titles, folder, dates and sharing or lock status. Defaults to most recently modified first.", notes),
  command("search_notes", "Search note titles and unlocked bodies. Match all words, any word or an exact phrase and return a short excerpt.", {...notes, query: str("Text to find."), match: choices("all_words","any_word","phrase"), search_in: choices("title","body","title_and_body")}, ["query"]),
  command("get_note", "Read a note by ID, including text or formatted HTML, metadata and attachment names.", {id, format}, ["id"]),
  command("create_note", "Create a note in the chosen folder or the account’s default folder. Plain text by default.", {folder, account, title: str("First line of the note."), body: str("Note content."), format}, ["body"], false),
  command("update_note", "Append (default), prepend or replace the body of an unlocked note. Replacement includes the title line. Notes containing attachments cannot be rewritten.", {id, body: str("Content to insert."), format, mode: choices("append","prepend","replace"), expected_modified: str("Modification timestamp from get_note for conflict detection.")}, ["id","body"], false),
  command("move_note", "Move a note by ID to another folder.", {id, folder, account}, ["id","folder"], false),
  command("delete_note", "Delete an unlocked note by ID. Confirm with the owner first.", {id}, ["id"], false, true),
  command("create_note_folder", "Create a folder in an account or a parent folder.", {account,parent: folder,name: str("Folder name.")}, ["name"],false),
  command("rename_note_folder", "Rename a folder.", {account,folder,name: str("New folder name.")}, ["folder","name"],false),
  command("delete_note_folder", "Delete an empty folder. Confirm with the owner first.", {account,folder}, ["folder"],false,true),
  command("list_chats", "List conversations by last activity with participants, service and message counts. Search by name, phone or email.", {query:str("Substring."),is_group:bool,...page}),
  command("search_messages", "Search locally synced message text and filter by conversation, sender, direction, date, service, attachments and read status.", {...messages, query:str("Text to match."), match:choices("all_words","any_word","phrase"), sort:choices("newest","oldest"), ...page}),
  command("get_chat_messages", "Read a conversation in chronological order. Returns the latest page by default. Use before_id to page backward.", {...chat, before_id:integer(1),after_id:integer(1),after:date,before:date,...page}, ["chat_id"]),
  command("get_message", "Read a message, its attachment metadata and nearby messages in the same chat.", {id:integer(1),context:integer(0,50)}, ["id"]),
  command("list_message_attachments", "List attachment filenames, MIME types, sizes and local paths.", {...messages,filename:str("Filename substring."),type:choices("image","video","audio"),...page}),
  command("get_unread_messages", "List unread incoming messages, newest first.", {...chat,after:date,...page}),
  command("get_message_stats", "Count messages sent and received, grouped by conversation, sender handle, service or local calendar date.", {...messages,group_by:choices("chat","contact","service","day","month","year","none"),...page}),
];

export const macCommandNames = new Set(macCommands.map(c => c.name));

export function validateMacArgs(name: string, args: Record<string, unknown>): string | undefined {
  const spec = macCommands.find(c => c.name === name);
  if (!spec) return;
  for (const key of spec.required) if (!(key in args)) return `Missing ${key}.`;
  for (const [key, value] of Object.entries(args)) {
    const field = spec.fields[key];
    if (!Object.hasOwn(spec.fields,key) || !field) return `Unknown field: ${key}.`;
    if (field.type === "integer") {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < (field.minimum ?? 0) || value > (field.maximum ?? Number.MAX_SAFE_INTEGER)) return `Invalid ${key}.`;
    } else if (typeof value !== field.type || (field.enum && !field.enum.includes(value as string))) return `Invalid ${key}.`;
  }
}
