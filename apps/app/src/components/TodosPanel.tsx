"use client";

import { useCallback, useEffect, useState } from "react";
import { Check, Plus, RefreshCw, X } from "@/components/ui/icons";
import { DotGrid, WaitLine } from "@/components/ui/DotGrid";

import { apiDelete, apiGet, apiPatch, apiPost } from "@/lib/api";

interface Todo {
  id: string;
  title: string;
  source_text: string | null;
  done: boolean;
  done_at: string | null;
  created_at: string;
  group_id?: string | null;
  group_name?: string | null;
  assigned_by_user_id?: string | null;
  assigned_by_name?: string | null;
}

interface ExtractResponse {
  status: string;
  extractor: string;
  extracted_total: number;
  inserted_new: number;
}

/** How long a short status line stays before it clears itself. */
const NOTE_MS = 5000;

/**
 * The person's to-do list: what they add themselves, what a team gives them, and what the persona picks out
 * of the playbook. Shown as the second view of Needs you.
 */
export default function TodosPanel({ onChanged }: { onChanged?: () => void }) {
  const [todos, setTodos] = useState<Todo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [fromPlaybook, setFromPlaybook] = useState(true);
  const [savingSwitch, setSavingSwitch] = useState(false);
  const [title, setTitle] = useState("");
  const [adding, setAdding] = useState(false);

  const showTodos = useCallback((data: { todos: Todo[] }) => {
    setTodos(data.todos);
    setError(null);
    setLoading(false);
  }, []);

  const showLoadFailed = useCallback((err: unknown) => {
    console.error("Loading the to-do list failed", err);
    setError("Your to-dos did not load. Try again.");
    setLoading(false);
  }, []);

  // Read past the short cache of reads: this list changes from this page, and a remembered copy would
  // bring back a to-do that was just ticked or removed.
  const readTodos = useCallback(() => apiGet<{ todos: Todo[] }>("/api/todos/", { noCache: true }), []);

  useEffect(() => {
    readTodos().then(showTodos).catch(showLoadFailed);
  }, [readTodos, showTodos, showLoadFailed]);

  useEffect(() => {
    apiGet<{ auto_extract: boolean }>("/api/todos/settings")
      .then((data) => setFromPlaybook(data.auto_extract))
      .catch((err: unknown) => {
        // A person with no persona yet has no setting. The switch then shows its default, which is on.
        console.warn("Reading the to-do setting failed", err);
      });
  }, []);

  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(null), NOTE_MS);
    return () => clearTimeout(timer);
  }, [note]);

  const toggleFromPlaybook = useCallback(async () => {
    const next = !fromPlaybook;
    setFromPlaybook(next);
    setSavingSwitch(true);
    try {
      await apiPatch<{ auto_extract: boolean }>("/api/todos/settings", { auto_extract: next });
    } catch (err) {
      console.error("Saving the to-do setting failed", err);
      setFromPlaybook(!next);
      setNote("That did not save. Try again.");
    } finally {
      setSavingSwitch(false);
    }
  }, [fromPlaybook]);

  const addTodo = useCallback(async () => {
    const text = title.trim();
    if (!text) return;
    setAdding(true);
    try {
      const todo = await apiPost<Todo>("/api/todos/", { title: text });
      setTodos((prev) => [todo, ...prev]);
      setTitle("");
      onChanged?.();
    } catch (err) {
      console.error("Adding a to-do failed", err);
      setNote("That was not added. Try again.");
    } finally {
      setAdding(false);
    }
  }, [title, onChanged]);

  const readPlaybook = useCallback(async () => {
    setReading(true);
    setNote(null);
    try {
      const data = await apiPost<ExtractResponse>("/api/todos/extract", {});
      showTodos(await readTodos());
      onChanged?.();
      if (data.inserted_new > 0) {
        setNote(`Added ${data.inserted_new} from your playbook.`);
      } else if (data.extracted_total === 0) {
        setNote("Your playbook has nothing to do in it yet.");
      } else {
        setNote("Nothing new in your playbook.");
      }
    } catch (err) {
      console.error("Reading the playbook for to-dos failed", err);
      setNote("Your playbook could not be read just now.");
    } finally {
      setReading(false);
    }
  }, [readTodos, showTodos, onChanged]);

  // Each change shows at once and is put back if the server refuses it, so the list never claims
  // something that was not saved.
  const toggleDone = async (todo: Todo) => {
    const next = !todo.done;
    setTodos((prev) => prev.map((t) => (t.id === todo.id ? { ...t, done: next } : t)));
    try {
      await apiPatch(`/api/todos/${todo.id}`, { done: next });
      onChanged?.();
    } catch (err) {
      console.error("Ticking a to-do failed", err);
      setTodos((prev) => prev.map((t) => (t.id === todo.id ? { ...t, done: !next } : t)));
      setNote("That did not save. Try again.");
    }
  };

  const removeTodo = async (todo: Todo) => {
    setTodos((prev) => prev.filter((t) => t.id !== todo.id));
    try {
      await apiDelete(`/api/todos/${todo.id}`);
      onChanged?.();
    } catch (err) {
      console.error("Removing a to-do failed", err);
      setTodos((prev) => [...prev, todo]);
      setNote("That was not removed. Try again.");
    }
  };

  const renameTodo = async (todo: Todo, nextTitle: string) => {
    const before = todo.title;
    setTodos((prev) => prev.map((t) => (t.id === todo.id ? { ...t, title: nextTitle } : t)));
    try {
      await apiPatch(`/api/todos/${todo.id}`, { title: nextTitle });
      onChanged?.();
    } catch (err) {
      console.error("Renaming a to-do failed", err);
      setTodos((prev) => prev.map((t) => (t.id === todo.id ? { ...t, title: before } : t)));
      setNote("That did not save. Try again.");
    }
  };

  const open = todos.filter((t) => !t.done);
  const done = todos.filter((t) => t.done);

  return (
    <div className="todos">
      <form
        className="todos-add"
        onSubmit={(event) => {
          event.preventDefault();
          void addTodo();
        }}
      >
        <input
          type="text"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="Add something to do"
          aria-label="Add something to do"
          disabled={adding}
        />
        <button type="submit" className="pd-btn pd-btn--primary" disabled={adding || !title.trim()}>
          <Plus size={14} aria-hidden="true" />
          Add
        </button>
      </form>

      <div className="todos-playbook">
        <button
          type="button"
          role="switch"
          aria-checked={fromPlaybook}
          className="todos-switch"
          onClick={() => void toggleFromPlaybook()}
          disabled={savingSwitch}
        >
          <span className={fromPlaybook ? "todos-switch-track is-on" : "todos-switch-track"} aria-hidden="true">
            <span />
          </span>
          Add what my playbook says I should do
        </button>
        <button type="button" className="pd-btn" onClick={() => void readPlaybook()} disabled={reading}>
          {reading ? <DotGrid /> : <RefreshCw size={14} aria-hidden="true" />}
          {reading ? "Reading" : "Read it now"}
        </button>
      </div>

      {note && (
        <p className="todos-note" role="status">
          {note}
        </p>
      )}

      {loading && <WaitLine className="pd-empty" label="Loading" />}
      {error && (
        <p className="pd-empty" role="alert">
          {error}
        </p>
      )}

      {!loading && !error && todos.length === 0 && (
        <div className="todos-none">
          <b>Nothing to do yet</b>
          <p>
            Add something above. Your agent also adds what it finds in your playbook, and what a team gives you.
          </p>
        </div>
      )}

      {open.length > 0 && (
        <section className="todos-group" aria-label="Open">
          <h2>
            Open <i>{open.length}</i>
          </h2>
          <ul>
            {open.map((todo) => (
              <TodoItem key={todo.id} todo={todo} onToggle={toggleDone} onDelete={removeTodo} onRename={renameTodo} />
            ))}
          </ul>
        </section>
      )}

      {done.length > 0 && (
        <section className="todos-group is-done" aria-label="Done">
          <h2>
            Done <i>{done.length}</i>
          </h2>
          <ul>
            {done.map((todo) => (
              <TodoItem key={todo.id} todo={todo} onToggle={toggleDone} onDelete={removeTodo} onRename={renameTodo} />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function TodoItem({
  todo,
  onToggle,
  onDelete,
  onRename,
}: {
  todo: Todo;
  onToggle: (todo: Todo) => void;
  onDelete: (todo: Todo) => void;
  onRename: (todo: Todo, title: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);

  const commit = () => {
    const next = (draft ?? "").trim();
    setDraft(null);
    if (next && next !== todo.title) onRename(todo, next);
  };

  const from = [todo.assigned_by_name && `From ${todo.assigned_by_name}`, todo.group_name && `in ${todo.group_name}`]
    .filter(Boolean)
    .join(" ");

  return (
    <li className={todo.done ? "todo is-done" : "todo"}>
      <button
        type="button"
        role="checkbox"
        aria-checked={todo.done}
        aria-label={todo.done ? `Mark "${todo.title}" as not done` : `Mark "${todo.title}" as done`}
        className="todo-tick"
        onClick={() => onToggle(todo)}
      >
        {todo.done && <Check size={12} strokeWidth={3} aria-hidden="true" />}
      </button>
      <div className="todo-body">
        {draft !== null ? (
          <input
            autoFocus
            value={draft}
            aria-label="To-do"
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === "Enter") commit();
              if (event.key === "Escape") setDraft(null);
            }}
          />
        ) : (
          <button type="button" className="todo-title" title="Change the words" onClick={() => setDraft(todo.title)}>
            {todo.title}
          </button>
        )}
        {from && <span className="todo-from">{from}</span>}
      </div>
      <button type="button" className="todo-remove" onClick={() => onDelete(todo)} aria-label={`Remove "${todo.title}"`}>
        <X size={14} aria-hidden="true" />
      </button>
    </li>
  );
}
