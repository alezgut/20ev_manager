import React, { useEffect, useRef, useState } from 'react';
import { StickyNote } from 'lucide-react';
import { NOTE_COLORS, noteKey, savePlayerNote, usePlayerNotes } from './playerNotes';
import type { PlayerNoteColor } from '../../api/client';

/** Colour tag + note text for one player (saved on blur / colour click); shown in popup windows. */
export const PlayerNoteEditor: React.FC<{ name: string }> = ({ name }) => {
  const key = noteKey(name);
  const notes = usePlayerNotes();
  const note = key ? notes[key] : undefined;
  const [text, setText] = useState(note?.text ?? '');
  const [saving, setSaving] = useState(false);
  const editing = useRef(false);

  // Follow edits from other windows while the field is not being typed in.
  useEffect(() => {
    if (!editing.current) setText(note?.text ?? '');
  }, [note?.text]);

  if (!key) return null;

  const save = async (color: PlayerNoteColor | null, t: string) => {
    setSaving(true);
    try {
      await savePlayerNote(key, color, t);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="pd-note-editor">
      <StickyNote size={13} className="pd-note-ic" />
      <div className="pd-note-swatches" role="group" aria-label="Метка игрока">
        {NOTE_COLORS.map((c) => (
          <button
            key={c.id}
            type="button"
            className={`pd-note-swatch${note?.color === c.id ? ' is-on' : ''}`}
            style={{ background: c.css }}
            title={note?.color === c.id ? 'Снять метку' : `Метка: ${c.ru}`}
            aria-pressed={note?.color === c.id}
            onClick={() => void save(note?.color === c.id ? null : c.id, text)}
          />
        ))}
      </div>
      <textarea
        className="pd-note-text"
        rows={1}
        placeholder={`Заметка о ${key}…`}
        value={text}
        maxLength={2000}
        onFocus={() => (editing.current = true)}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          editing.current = false;
          if (text.trim() !== (note?.text ?? '')) void save(note?.color ?? null, text);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            (e.target as HTMLTextAreaElement).blur();
          }
        }}
      />
      {saving ? <span className="pd-note-saving">…</span> : null}
    </div>
  );
};
