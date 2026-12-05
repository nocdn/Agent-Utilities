// Executed by OSAKit in Agent Utilities, using the signed app's Apple Events consent.
function notesCommand(command, p) {
    const app = Application("com.apple.Notes");
    if (command === "authorize") return {accounts: app.accounts.length};
    const accounts = app.accounts().filter(a => !p.account || command === "move_note" || [a.name(), a.id()].includes(p.account));
    if (p.account && command !== "move_note" && accounts.length !== 1) throw Error("Choose one account by ID.");
    const folders = [];
    const visited = new Set();
    function available(f, action) {
        try { action(f); }
        catch (err) {
            // Notes can retain unresolvable object specifiers for recently deleted folders.
            if (err.errorNumber !== -1728 && !/can.t get object/i.test(String(err))) throw err;
        }
    }
    function walk(f, account, parent, deleted) {
        const id = f.id();
        if (visited.has(id)) return;
        visited.add(id);
        const name = f.name();
        const path = parent ? parent + "/" + name : name;
        const item = {ref:f, id, name, path, account:account.name(), account_id:account.id(),
                      deleted:deleted || name === "Recently Deleted"};
        folders.push(item);
        if (!item.deleted) for (const child of f.folders()) available(child, c => walk(c, account, path, false));
    }
    for (const account of accounts) {
        for (const f of account.folders()) {
            available(f, ref => { if (ref.container().id() === account.id()) walk(ref, account, "", false); });
        }
    }
    function folder(key, account) {
        const matches = folders.filter(f => [f.id,f.path,f.name].includes(key) && (!account || [f.account,f.account_id].includes(account)));
        if (matches.length !== 1) throw Error("Folder missing or ambiguous. Use list_note_folders and an ID.");
        return matches[0];
    }
    function metadata(n,f) {
        return {id:n.id(), title:n.name(), folder:f.path, folder_id:f.id, account:f.account,
                created:n.creationDate().toISOString(), modified:n.modificationDate().toISOString(),
                locked:n.passwordProtected(), shared:n.shared()};
    }
    function escapeHTML(s) {
        return s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
    }
    function body() {
        return p.format === "html" ? p.body : p.body.split(/\r?\n/).map(l=>"<div>"+(escapeHTML(l)||"<br>")+"</div>").join("");
    }
    function writableFolder(item) {
        if (item.deleted) throw Error("Choose a folder outside Recently Deleted.");
        return item.ref;
    }
    if (command === "list_note_folders") return {folders:folders.map(({ref,deleted,...f})=>f)};
    if (command === "create_note_folder" || command === "create_note") {
        const account = p.account ? accounts[0] : app.defaultAccount();
        if (command === "create_note_folder") {
            if (!p.name.trim()) throw Error("A folder name is required.");
            const parent = p.parent ? writableFolder(folder(p.parent)) : account;
            const f = app.Folder({name:p.name});
            parent.folders.push(f);
            return {id:f.id(),name:f.name()};
        }
        const dest = p.folder ? writableFolder(folder(p.folder)) : account.defaultFolder();
        const n = app.Note({body:(p.title ? "<h1>"+escapeHTML(p.title)+"</h1>" : "")+body()});
        dest.notes.push(n);
        return {id:n.id(),title:n.name()};
    }
    if (command === "delete_note_folder" || command === "rename_note_folder") {
        const f = writableFolder(folder(p.folder));
        if (command === "rename_note_folder") {
            if (!p.name.trim()) throw Error("A folder name is required.");
            f.name = p.name;
            return {id:f.id(),name:f.name()};
        }
        // Notes keeps obsolete child specifiers after a subfolder is moved to Trash.
        // Count only live children that still belong to the selected folder.
        let occupied = false;
        for (const child of f.notes().concat(f.folders())) {
            available(child, c => { if (c.container().id() === f.id()) occupied = true; });
        }
        if (occupied) throw Error("Only empty folders can be deleted.");
        app.delete(f);
        return {deleted:true};
    }
    if (p.id) {
        const n = app.notes.byId(p.id);
        if (!n.exists()) throw Error("Note not found.");
        const f = folder(n.container().id());
        const meta = metadata(n,f);
        if (meta.locked) throw Error("This note is password protected.");
        if (command === "get_note") return {...meta,body:p.format === "html" ? n.body() : n.plaintext(),
            attachments:n.attachments().map(a=>({id:a.id(),name:a.name()}))};
        writableFolder(f);
        if (command === "move_note") {
            app.move(n,{to:writableFolder(folder(p.folder,p.account))});
            return {moved:true};
        }
        if (command === "delete_note") { app.delete(n); return {deleted:true}; }
        if (command === "update_note") {
            if (p.expected_modified && meta.modified !== p.expected_modified) throw Error("The note has changed. Read it again before editing.");
            if (n.attachments.length) throw Error("This note contains attachments. Rewriting its HTML can remove them.");
            const html = body();
            n.body = p.mode === "replace" ? html : p.mode === "prepend" ? html+n.body() : n.body()+html;
            return metadata(n,f);
        }
    }
    if (!["list_notes","search_notes"].includes(command)) throw Error("Unknown Notes tool.");
    const selected = p.folder && folder(p.folder);
    const results = [];
    const text = (p.query||"").trim().toLowerCase();
    const terms = p.match === "phrase" ? [text] : text.split(/\s+/);
    const bounds = ["created_after","created_before","modified_after","modified_before"].filter(k=>p[k]).map(k=>{
        const t = Date.parse(p[k]);
        if (!Number.isFinite(t)) throw Error("Invalid date for "+k);
        return [k.split("_")[0],k.endsWith("_after"),t];
    });
    for (const f of folders) {
        if (f.deleted || (selected && f.id !== selected.id && !(p.include_subfolders !== false && f.account_id === selected.account_id && f.path.startsWith(selected.path+"/")))) continue;
        const collection = f.ref.notes;
        // Fetch each column in one Apple Event per folder. One event per property per
        // note takes minutes on a large library and can exceed the MCP deadline.
        const ids = collection.id();
        if (!ids.length) continue;
        const titles = collection.name(), created = collection.creationDate(), modified = collection.modificationDate();
        const locked = collection.passwordProtected(), shared = collection.shared();
        const bodies = new Map();
        if (text && p.search_in !== "title") {
            const readable = collection.whose({passwordProtected:false});
            const keys = readable.id(), values = readable.plaintext();
            keys.forEach((key,i)=>bodies.set(key,values[i] || ""));
        }
        for (let i=0; i<ids.length; i++) {
            const row = {id:ids[i],title:titles[i],created:created[i].toISOString(),modified:modified[i].toISOString(),
                         folder:f.path,folder_id:f.id,account:f.account,locked:locked[i],shared:shared[i]};
            if (["shared","locked"].some(k=>p[k] !== undefined && p[k] !== row[k])) continue;
            if (bounds.some(([k,after,t])=>after ? Date.parse(row[k]) < t : Date.parse(row[k]) >= t)) continue;
            if (text) {
                const plain = bodies.get(row.id) || "";
                const source = (p.search_in === "body" ? plain : row.title+"\n"+plain).toLowerCase();
                if (!terms[p.match === "any_word" ? "some" : "every"](word=>source.includes(word))) continue;
                const at = Math.max(0,plain.toLowerCase().indexOf(terms[0])-45);
                row.excerpt = plain.slice(at,at+180);
            }
            results.push(row);
        }
    }
    const [key,dir] = (p.sort || "modified_desc").split("_");
    results.sort((a,b)=>(a[key].localeCompare(b[key])*(dir==="asc"?1:-1)) || a.id.localeCompare(b.id));
    const start = p.offset || 0, end = start + (p.limit || 50);
    return {notes:results.slice(start,end),total:results.length,next_offset:end<results.length?end:null};
}
