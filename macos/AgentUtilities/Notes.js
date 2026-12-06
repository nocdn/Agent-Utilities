// Executed by OSAKit in Agent Utilities, using the signed app's Apple Events consent.
// Errors thrown as "code: message" are passed to the agent with that code.
function fail(code, message) { throw Error(code + ": " + message); }

// MARK: HTML <-> Markdown

function escapeHTML(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function decodeEntities(s) {
    return s.replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"")
        .replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(+n))
        .replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, "&");
}

function inlineMarkdown(text) {
    // Code spans are protected first so nothing inside them is formatted.
    const codes = [];
    let s = escapeHTML(text).replace(/`([^`]+)`/g, (m, c) => { codes.push(c); return "\u0000" + (codes.length - 1) + "\u0000"; });
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label, url) => '<a href="' + url + '">' + label + "</a>");
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (m, pre, url) => pre + '<a href="' + url + '">' + url + "</a>");
    s = s.replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, (m, a, b) => "<b>" + (a || b) + "</b>");
    s = s.replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\*)/g, (m, pre, t) => pre + "<i>" + t + "</i>");
    s = s.replace(/(^|[^_\w])_([^_\s][^_]*?)_(?!\w)/g, (m, pre, t) => pre + "<i>" + t + "</i>");
    s = s.replace(/~~([^~]+)~~/g, "<strike>$1</strike>");
    return s.replace(/\u0000(\d+)\u0000/g, (m, i) => "<tt>" + codes[+i] + "</tt>");
}

function markdownToHTML(md) {
    const lines = String(md).replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    const lists = []; // stack of {tag, indent}
    const closeLists = (indent) => {
        while (lists.length && lists[lists.length - 1].indent >= indent) out.push("</" + lists.pop().tag + ">");
    };
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        // Fenced code: one monospaced line per line.
        if (/^\s*```/.test(line)) {
            closeLists(0);
            i++;
            while (i < lines.length && !/^\s*```/.test(lines[i])) {
                out.push("<div><tt>" + (escapeHTML(lines[i]).replace(/ /g, "&nbsp;") || "<br>") + "</tt></div>");
                i++;
            }
            continue;
        }
        // Tables: a header row followed by a |---| separator.
        if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
            closeLists(0);
            const cells = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map(c => inlineMarkdown(c.trim()));
            const rows = [cells(line)];
            i += 2;
            while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(cells(lines[i++]));
            i--;
            out.push("<table><tbody>" + rows.map((r, n) => "<tr>" + r.map(c => "<td>" + (n === 0 ? "<b>" + c + "</b>" : c) + "</td>").join("") + "</tr>").join("") + "</tbody></table>");
            continue;
        }
        const item = line.match(/^(\s*)([-*+]|\d+[.)])\s+(\[([ xX])\]\s+)?(.*)$/);
        if (item) {
            const indent = item[1].replace(/\t/g, "    ").length;
            const tag = /\d/.test(item[2]) ? "ol" : "ul";
            const box = item[3] ? (item[4] === " " ? "☐ " : "☑ ") : "";
            if (tag === "ol") {
                // Notes turns imported <ol> into bullets, so numbered items keep their numbers as text.
                closeLists(indent);
                out.push("<div>" + "&nbsp;".repeat(indent * 2) + item[2].replace(")", ".") + " " + box + inlineMarkdown(item[5]) + "</div>");
                continue;
            }
            closeLists(indent + 1);
            if (!lists.length || lists[lists.length - 1].indent < indent) {
                out.push("<" + tag + ">");
                lists.push({tag, indent});
            } else if (lists[lists.length - 1].tag !== tag) {
                out.push("</" + lists.pop().tag + ">", "<" + tag + ">");
                lists.push({tag, indent});
            }
            out.push("<li>" + box + inlineMarkdown(item[5]) + "</li>");
            continue;
        }
        closeLists(0);
        const heading = line.match(/^(#{1,6})\s+(.*)$/);
        if (heading) {
            const level = heading[1].length;
            const text = inlineMarkdown(heading[2]);
            out.push(level <= 3 ? "<div><h" + level + ">" + text + "</h" + level + "></div>" : "<div><b>" + text + "</b></div>");
        } else if (/^\s*>\s?/.test(line)) {
            out.push("<div><i>" + (inlineMarkdown(line.replace(/^\s*>\s?/, "")) || "<br>") + "</i></div>");
        } else if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
            out.push("<div><br></div>");
        } else {
            out.push("<div>" + (inlineMarkdown(line) || "<br>") + "</div>");
        }
    }
    closeLists(0);
    return out.join("");
}

function textToHTML(text) {
    return String(text).replace(/\r\n?/g, "\n").split("\n").map(l => "<div>" + (escapeHTML(l) || "<br>") + "</div>").join("");
}

function htmlToMarkdown(html) {
    let s = String(html).replace(/\r?\n/g, "");
    // Notes stores Title/Heading/Subheading as bold text in a larger font size.
    s = s.replace(/<div>((?:<(?:b|font|span)\b[^>]*>)+)([\s\S]*?)((?:<\/(?:b|font|span)>)+)(<br>)?<\/div>/gi, (m, open, inner, close) => {
        const size = +((open.match(/font-size:\s*(\d+)px/i) || [])[1] || 0);
        if (size < 15 || /<div/i.test(inner) || !/<b\b/i.test(open)) return m;
        const level = size >= 22 ? 1 : size >= 17 ? 2 : 3;
        return "<div><h" + level + ">" + inner.replace(/<\/?(b|font|span)\b[^>]*>/gi, "") + "</h" + level + "></div>";
    });
    s = s.replace(/<table[^>]*>([\s\S]*?)<\/table>/gi, (m, inner) => {
        const rows = [];
        for (const r of inner.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
            rows.push([...r[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(c => htmlToMarkdown(c[1]).replace(/\n+/g, " ").replace(/\|/g, "\\|").trim()));
        }
        if (!rows.length) return "";
        rows[0] = rows[0].map(c => c.replace(/^\*\*([\s\S]*)\*\*$/, "$1"));
        const width = Math.max(...rows.map(r => r.length));
        const line = r => "| " + Array.from({length: width}, (_, i) => r[i] || "").join(" | ") + " |";
        return "<div>\u0001" + [line(rows[0]), "| " + Array(width).fill("---").join(" | ") + " |"].concat(rows.slice(1).map(line)).join("\u0002") + "</div>";
    });
    let out = "";
    const lists = [];
    const links = [];
    const fonts = [];
    let code = 0, codeStart = 0;
    // Monospaced runs (<tt>, or a Courier/Menlo font) become `code`; nested runs share one pair.
    const codeOpen = () => { if (code++ === 0) { codeStart = out.length; out += "`"; } };
    const codeClose = () => {
        if (code === 0 || --code > 0) return;
        const inner = out.slice(codeStart + 1);
        out = inner.trim() ? out + "`" : out.slice(0, codeStart) + inner;
    };
    const newline = () => { if (out && !out.endsWith("\n")) out += "\n"; };
    for (const token of s.match(/<[^>]+>|[^<]+/g) || []) {
        if (token[0] !== "<") { out += decodeEntities(token); continue; }
        const close = token[1] === "/";
        const tag = (token.match(/^<\/?\s*([a-z0-9]+)/i) || [, ""])[1].toLowerCase();
        switch (tag) {
            case "h1": case "h2": case "h3": case "h4": case "h5": case "h6":
                if (close) out += "\n"; else { newline(); out += "#".repeat(+tag[1]) + " "; }
                break;
            case "div": case "p": case "blockquote":
                if (close) newline();
                else if (tag === "blockquote") { newline(); out += "> "; }
                break;
            case "br": out += "\n"; break;
            case "b": case "strong": out += "**"; break;
            case "i": case "em": out += "*"; break;
            case "strike": case "s": case "del": out += "~~"; break;
            case "tt": case "code": case "pre": if (close) codeClose(); else codeOpen(); break;
            case "font":
                if (close) { if (fonts.pop()) codeClose(); }
                else {
                    const mono = /face="[^"]*(courier|menlo|monaco|mono)/i.test(token);
                    fonts.push(mono);
                    if (mono) codeOpen();
                }
                break;
            case "ul": case "ol":
                if (close) { lists.pop(); if (!lists.length) newline(); }
                else { lists.push({tag, n: 0}); }
                break;
            case "li":
                if (!close && lists.length) {
                    newline();
                    const list = lists[lists.length - 1];
                    out += "  ".repeat(lists.length - 1) + (list.tag === "ol" ? (++list.n) + ". " : "- ");
                }
                break;
            case "a":
                if (close) { const href = links.pop(); out += href ? "](" + href + ")" : ""; }
                else { const href = (token.match(/href="([^"]*)"/i) || [])[1]; links.push(href); if (href) out += "["; }
                break;
            case "img": out += "[image]"; break;
        }
    }
    return out.replace(/\u0001/g, "\n").replace(/\u0002/g, "\n").replace(/\*\*(\s*)\*\*/g, "$1")
        .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/// Replaces the first line, keeping its formatting when it is a single run of text.
function retitle(html, title) {
    const first = html.match(/^\s*<div>[\s\S]*?<\/div>/i);
    const heading = "<div><h1>" + escapeHTML(title) + "</h1></div>";
    if (!first) return heading + html;
    const run = first[0].match(/^(\s*<div>(?:<[^\/][^>]*>)*)([^<]+)((?:<\/[^>]+>)*(?:<br>)?<\/div>)$/i);
    return (run ? run[1] + escapeHTML(title) + run[3] : heading) + html.slice(first[0].length);
}

function toHTML(body, format) {
    if (format === "html") return String(body);
    if (format === "text") return textToHTML(body);
    return markdownToHTML(body);
}

// MARK: Commands

function notesCommand(command, p) {
    const app = Application("com.apple.Notes");
    if (command === "authorize") return {accounts: app.accounts.length};
    if (p.account && !app.accounts().some(a => [a.name(), a.id()].includes(p.account))) {
        fail("not_found", "No Notes account called “" + p.account + "”. Use list_note_folders to see accounts.");
    }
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
        const item = {ref: f, id, name, path, account: account.name(), account_id: account.id(),
                      deleted: deleted || name === "Recently Deleted"};
        folders.push(item);
        if (!item.deleted) for (const child of f.folders()) available(child, c => walk(c, account, path, false));
    }
    for (const account of app.accounts()) {
        for (const f of account.folders()) {
            available(f, ref => { if (ref.container().id() === account.id()) walk(ref, account, "", false); });
        }
    }
    const inAccount = (f, account) => !account || [f.account, f.account_id].includes(account);
    function folder(key, account, options) {
        const lower = String(key).toLowerCase();
        let matches = folders.filter(f => [f.id, f.path, f.name].includes(key) && inAccount(f, account));
        if (!matches.length) matches = folders.filter(f => [f.path.toLowerCase(), f.name.toLowerCase()].includes(lower) && inAccount(f, account));
        const live = matches.filter(f => !f.deleted);
        if (live.length === 1 || (matches.length === 1)) return live[0] || matches[0];
        if (!matches.length) {
            if (options && options.create) return createFolder(key, account);
            fail("not_found", "No folder “" + key + "”. Use list_note_folders, or pass create_folder: true.");
        }
        fail("invalid", "Several folders match “" + key + "”: " + matches.map(f => f.account + "/" + f.path + " (" + f.id + ")").join(", ") + ". Pass its id or the account.");
    }
    function createFolder(path, accountKey) {
        const account = accountKey ? app.accounts().find(a => [a.name(), a.id()].includes(accountKey)) : app.defaultAccount();
        const parts = String(path).split("/").filter(Boolean);
        let parent = null;
        let made = null;
        for (let i = 0; i < parts.length; i++) {
            const prefix = parts.slice(0, i + 1).join("/");
            const existing = folders.find(f => f.path === prefix && f.account_id === account.id() && !f.deleted);
            if (existing) { parent = existing; continue; }
            const f = app.Folder({name: parts[i]});
            (parent ? parent.ref : account).folders.push(f);
            made = {ref: f, id: f.id(), name: parts[i], path: prefix, account: account.name(), account_id: account.id(), deleted: false};
            folders.push(made);
            parent = made;
        }
        return made || parent;
    }
    function writable(item) {
        if (item.deleted) fail("invalid", "Choose a folder outside Recently Deleted.");
        return item;
    }
    function note(id) {
        const n = app.notes.byId(id);
        if (!n.exists()) fail("not_found", "No note with id " + id + ". Use list_notes or search_notes.");
        return n;
    }
    function summary(n, f) {
        return {id: n.id(), title: n.name(), folder: f.path, folder_id: f.id, account: f.account,
                created: n.creationDate().toISOString(), modified: n.modificationDate().toISOString(),
                locked: n.passwordProtected(), shared: n.shared(), in_recently_deleted: f.deleted || undefined};
    }
    function full(n, f) {
        const meta = summary(n, f);
        const attachments = n.attachments().map(a => {
            const o = {id: a.id(), name: a.name()};
            try { o.created = a.creationDate().toISOString(); } catch (e) {}
            return o;
        });
        if (meta.locked) return {...meta, attachments, body: null, note: "This note is locked with a password; its contents can't be read."};
        const format = p.format || "markdown";
        const html = n.body();
        const plain = n.plaintext();
        let body = format === "html" ? html : format === "text" ? plain : htmlToMarkdown(html);
        const max = p.max_chars || 100000;
        const truncated = body.length > max;
        if (truncated) body = body.slice(0, max);
        return {...meta, format, body, truncated: truncated || undefined, attachments,
                characters: plain.length, words: (plain.match(/\S+/g) || []).length};
    }

    if (command === "list_note_folders") {
        const accounts = app.accounts().filter(a => !p.account || [a.name(), a.id()].includes(p.account));
        const ids = new Set(accounts.map(a => a.id()));
        return {
            accounts: accounts.map(a => {
                const o = {id: a.id(), name: a.name()};
                try { o.default_folder = a.defaultFolder().name(); } catch (e) {}
                if (a.id() === app.defaultAccount().id()) o.is_default = true;
                return o;
            }),
            folders: folders.filter(f => ids.has(f.account_id)).map(f => {
                const o = {id: f.id, name: f.name, path: f.path, account: f.account};
                try { o.note_count = f.ref.notes.length; } catch (e) {}
                if (f.deleted) o.is_recently_deleted = true;
                return o;
            }),
        };
    }

    if (command === "create_note_folder") {
        const name = String(p.name || "").trim();
        if (!name || name.includes("/")) fail("invalid", "Give a folder name without slashes (use parent for subfolders).");
        const account = p.account ? app.accounts().find(a => [a.name(), a.id()].includes(p.account)) : app.defaultAccount();
        const parent = p.parent ? writable(folder(p.parent, p.account)) : null;
        const siblings = parent ? parent.ref.folders() : account.folders();
        if (siblings.some(f => { try { return f.name() === name; } catch (e) { return false; } })) fail("invalid", "A folder called “" + name + "” already exists there.");
        const f = app.Folder({name});
        (parent ? parent.ref : account).folders.push(f);
        return {id: f.id(), name: f.name(), path: parent ? parent.path + "/" + name : name, account: account.name()};
    }

    if (command === "rename_note_folder" || command === "delete_note_folder") {
        const f = writable(folder(p.folder, p.account));
        if (command === "rename_note_folder") {
            const name = String(p.name || "").trim();
            if (!name || name.includes("/")) fail("invalid", "Give a folder name without slashes.");
            f.ref.name = name;
            return {id: f.ref.id(), name: f.ref.name(), account: f.account};
        }
        // Notes keeps obsolete child specifiers after a subfolder is moved to Trash, so only live
        // children that still belong to each folder count.
        const notes = [], subfolders = [];
        function collect(ref) {
            const id = ref.id();
            for (const child of ref.notes()) available(child, c => { if (c.container().id() === id) notes.push(c); });
            for (const child of ref.folders()) available(child, c => { if (c.container().id() === id) { subfolders.push(c); collect(c); } });
        }
        collect(f.ref);
        if ((notes.length || subfolders.length) && p.include_notes !== true) {
            fail("invalid", "“" + f.path + "” contains " + notes.length + " notes and " + subfolders.length + " subfolders. Pass include_notes: true to delete them too (the notes go to Recently Deleted).");
        }
        // Deleting a folder through scripting erases its notes permanently; deleting each note first
        // keeps them recoverable in Recently Deleted.
        for (const n of notes) app.delete(n);
        for (const sub of subfolders.reverse()) available(sub, c => app.delete(c));
        app.delete(f.ref);
        return {deleted: true, folder: f.path, notes_moved_to_recently_deleted: notes.length, subfolders_deleted: subfolders.length};
    }

    if (command === "create_note") {
        let dest;
        if (p.folder) dest = writable(folder(p.folder, p.account, {create: p.create_folder === true}));
        else {
            const account = p.account ? app.accounts().find(a => [a.name(), a.id()].includes(p.account)) : app.defaultAccount();
            const id = account.defaultFolder().id();
            dest = folders.find(f => f.id === id);
        }
        const format = p.format || "markdown";
        let html = toHTML(p.body || "", format);
        if (p.title) html = "<div><h1>" + escapeHTML(p.title) + "</h1></div>" + html;
        const n = app.Note({body: html});
        dest.ref.notes.push(n);
        if (p.show) { n.show(); app.activate(); }
        return summary(n, dest);
    }

    if (command === "show_note") {
        if (p.id) { const n = note(p.id); n.show(); app.activate(); return {shown: n.name()}; }
        if (p.folder) { const f = folder(p.folder, p.account); f.ref.show(); app.activate(); return {shown: f.path}; }
        fail("invalid", "Pass id or folder.");
    }

    if (command === "get_note") {
        const ids = p.ids || (p.id ? [p.id] : []);
        if (!ids.length && p.title) {
            const wanted = String(p.title).trim().toLowerCase();
            for (const f of folders) {
                if (f.deleted) continue;
                const names = f.ref.notes.name(), keys = f.ref.notes.id();
                names.forEach((name, i) => { if (name.trim().toLowerCase() === wanted) ids.push(keys[i]); });
            }
            if (!ids.length) fail("not_found", "No note titled “" + p.title + "”. Try search_notes.");
            if (ids.length > 1) {
                return {status: "ambiguous", message: "Several notes have this title; call get_note with one id.",
                        matches: ids.map(id => { const n = note(id); return summary(n, folder(n.container().id())); })};
            }
        }
        if (!ids.length) fail("invalid", "Pass id, ids or title.");
        const notes = ids.map(id => { const n = note(id); return full(n, folder(n.container().id())); });
        return p.ids ? {notes} : notes[0];
    }

    if (["update_note", "move_note", "delete_note"].includes(command)) {
        const n = note(p.id);
        const f = folder(n.container().id());
        const meta = summary(n, f);
        if (command === "delete_note") {
            if (meta.locked) fail("invalid", "Locked notes can't be deleted remotely.");
            app.delete(n);
            return {deleted: true, title: meta.title, permanently: f.deleted,
                    note: f.deleted ? "It was already in Recently Deleted, so it's gone." : "Moved to Recently Deleted (recoverable for 30 days)."};
        }
        if (command === "move_note") {
            const dest = writable(folder(p.folder, p.account, {create: p.create_folder === true}));
            app.move(n, {to: dest.ref});
            return summary(note(p.id), dest);
        }
        // update_note
        if (meta.locked) fail("invalid", "This note is locked with a password and can't be changed.");
        if (p.expected_modified && Date.parse(meta.modified) !== Date.parse(p.expected_modified)) {
            fail("conflict", "The note changed since " + p.expected_modified + " (now " + meta.modified + "). Read it again before editing.");
        }
        const hasBody = p.body !== undefined && p.body !== null;
        const edits = p.edits || [];
        if (!hasBody && !edits.length && !p.title) fail("invalid", "Nothing to change: pass body, edits or title.");
        {
            let html = n.body();
            const tables = (html.match(/<object>\s*<table/gi) || []).length;
            if (n.attachments.length > tables) fail("invalid", "This note contains attachments (images, files, drawings or links with previews), which rewriting it would remove, so it can't be changed remotely.");
            const changes = [];
            for (const edit of edits) {
                const find = escapeHTML(edit.find);
                const variants = [find, find.replace(/ /g, "&nbsp;"), find.replace(/"/g, "&quot;")];
                const hit = variants.find(v => v && html.includes(v));
                if (!hit) fail("not_found", "Text not found: “" + edit.find + "”. It may span formatting changes; use get_note with format html, or replace the body.");
                const replacement = escapeHTML(edit.replace);
                const count = edit.all ? html.split(hit).length - 1 : 1;
                html = edit.all ? html.split(hit).join(replacement) : html.replace(hit, () => replacement);
                changes.push({find: edit.find, replaced: count});
            }
            if (hasBody) {
                const added = toHTML(p.body, p.format || "markdown");
                const mode = p.mode || "append";
                if (mode === "replace") {
                    const ownHeading = (p.format || "markdown") === "markdown" ? /^\s*#\s/.test(p.body) : /^\s*(<div>)?\s*<h1/i.test(added);
                    const title = p.title || (ownHeading ? null : meta.title);
                    html = (title ? "<div><h1>" + escapeHTML(title) + "</h1></div>" : "") + added;
                } else if (mode === "prepend") {
                    // Keep the title line first.
                    const first = html.match(/^\s*(<div>[\s\S]*?<\/div>|<h1>[\s\S]*?<\/h1>)/i);
                    html = first ? first[0] + added + html.slice(first[0].length) : added + html;
                } else {
                    html = html + added;
                }
            }
            // Notes' name property doesn't reliably rename a note: the title is the first line of the body.
            if (p.title && !(hasBody && (p.mode || "append") === "replace")) html = retitle(html, p.title);
            n.body = html;
            return {...summary(n, f), edits: changes.length ? changes : undefined};
        }
    }

    if (!["list_notes", "search_notes"].includes(command)) fail("unknown_command", "Unknown Notes tool " + command + ".");

    // MARK: Listing and search
    const selected = p.folder ? folder(p.folder, p.account) : null;
    const search = command === "search_notes";
    const query = String(p.query || "").trim();
    if (search && !query) fail("invalid", "query is required.");
    const sensitive = p.case_sensitive === true;
    const mode = p.match || "all_words";
    let regex = null, terms = [];
    if (search && mode === "regex") {
        try { regex = new RegExp(query, sensitive ? "g" : "gi"); } catch (e) { fail("invalid", "Invalid regular expression: " + e.message); }
    } else if (search) {
        terms = mode === "phrase" ? [query] : (query.match(/"[^"]+"|“[^”]+”|\S+/g) || []).map(t => t.replace(/^["“]|["”]$/g, ""));
    }
    const norm = s => sensitive ? s : s.toLowerCase();
    const needles = terms.map(norm);
    const searchIn = p.search_in || "title_and_body";
    const snippetLength = p.snippet_length === undefined ? (search ? 0 : 120) : p.snippet_length;
    const wantBodies = (search && searchIn !== "title") || snippetLength > 0;
    const bounds = ["created_after", "created_before", "modified_after", "modified_before"].filter(k => p[k]).map(k => {
        const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(p[k]) ? p[k] + "T00:00:00" : p[k]);
        if (!Number.isFinite(t)) fail("invalid", "Invalid date for " + k + ".");
        return [k.split("_")[0], k.endsWith("_after"), t];
    });
    const excerptCount = p.excerpts === undefined ? 3 : p.excerpts;
    function excerpts(plain) {
        const found = [];
        const source = norm(plain);
        const positions = [];
        if (regex) {
            regex.lastIndex = 0;
            let m;
            while ((m = regex.exec(plain)) && positions.length < 50) { positions.push([m.index, m[0].length]); if (!m[0].length) regex.lastIndex++; }
        } else {
            for (const t of needles) {
                let at = source.indexOf(t);
                while (at >= 0 && positions.length < 50) { positions.push([at, t.length]); at = source.indexOf(t, at + t.length); }
            }
        }
        positions.sort((a, b) => a[0] - b[0]);
        let lastEnd = -1;
        for (const [at, len] of positions) {
            if (found.length >= excerptCount) break;
            if (at < lastEnd) continue;
            const start = Math.max(0, at - 60), end = Math.min(plain.length, at + len + 80);
            found.push((start > 0 ? "…" : "") + plain.slice(start, end).replace(/\s+/g, " ").trim() + (end < plain.length ? "…" : ""));
            lastEnd = end;
        }
        return {excerpts: found, hits: positions.length};
    }
    const results = [];
    for (const f of folders) {
        if (f.deleted && p.include_recently_deleted !== true) continue;
        if (p.account && !inAccount(f, p.account)) continue;
        if (selected && f.id !== selected.id && !(p.include_subfolders !== false && f.account_id === selected.account_id && f.path.startsWith(selected.path + "/"))) continue;
        const collection = f.ref.notes;
        // Fetch each column in one Apple Event per folder. One event per property per
        // note takes minutes on a large library and can exceed the MCP deadline.
        const ids = collection.id();
        if (!ids.length) continue;
        const titles = collection.name(), created = collection.creationDate(), modified = collection.modificationDate();
        const locked = collection.passwordProtected(), shared = collection.shared();
        const bodies = new Map();
        if (wantBodies) {
            const readable = collection.whose({passwordProtected: false});
            const keys = readable.id(), values = readable.plaintext();
            keys.forEach((key, i) => bodies.set(key, values[i] || ""));
        }
        for (let i = 0; i < ids.length; i++) {
            const row = {id: ids[i], title: titles[i], folder: f.path, folder_id: f.id, account: f.account,
                         created: created[i].toISOString(), modified: modified[i].toISOString(), locked: locked[i], shared: shared[i]};
            if (f.deleted) row.in_recently_deleted = true;
            if (["shared", "locked"].some(k => p[k] !== undefined && p[k] !== row[k])) continue;
            if (bounds.some(([k, after, t]) => after ? Date.parse(row[k]) < t : Date.parse(row[k]) >= t)) continue;
            const plain = bodies.get(row.id) || "";
            if (search) {
                const title = row.title || "";
                const haystack = searchIn === "title" ? title : searchIn === "body" ? plain : title + "\n" + plain;
                let ok;
                if (regex) { regex.lastIndex = 0; ok = regex.test(haystack); }
                else {
                    const h = norm(haystack);
                    ok = mode === "any_word" ? needles.some(t => h.includes(t)) : needles.every(t => h.includes(t));
                }
                if (!ok) continue;
                const inTitle = regex ? (regex.lastIndex = 0, regex.test(title)) : needles.filter(t => norm(title).includes(t)).length;
                const e = searchIn === "title" ? {excerpts: [], hits: 0} : excerpts(plain);
                row.score = (inTitle ? 100 * (+inTitle || 1) : 0) + Math.min(e.hits, 50) + (norm(title) === norm(query) ? 500 : 0);
                if (excerptCount > 0 && e.excerpts.length) row.excerpts = e.excerpts;
                row.matches = e.hits;
            }
            if (snippetLength > 0 && plain) {
                const body = plain.startsWith(row.title) ? plain.slice(row.title.length) : plain;
                const text = body.replace(/\s+/g, " ").trim();
                row.snippet = text.length > snippetLength ? text.slice(0, snippetLength) + "…" : text;
            }
            results.push(row);
        }
    }
    const sort = p.sort || (search ? "relevance" : "modified_desc");
    if (sort === "relevance") results.sort((a, b) => (b.score || 0) - (a.score || 0) || b.modified.localeCompare(a.modified));
    else {
        const [key, dir] = sort.split("_");
        results.sort((a, b) => (String(a[key]).localeCompare(String(b[key])) * (dir === "asc" ? 1 : -1)) || a.id.localeCompare(b.id));
    }
    results.forEach(r => delete r.score);
    const start = p.offset || 0, end = start + (p.limit || (search ? 25 : 50));
    return {notes: results.slice(start, end), total: results.length, next_offset: end < results.length ? end : null};
}
