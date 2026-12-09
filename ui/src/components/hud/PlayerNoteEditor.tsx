import React, { useEffect, useRef, useState } from 'react';
import { StickyNote } from 'lucide-react';
import { NOTE_COLORS, noteKey, savePlayerNote, usePlayerNotes } from './playerNotes';
import type { PlayerNoteColor } from '../../api/client';
import { useI18n } from '../../i18n';

/** Colour tag + note text for one player (saved on blur / colour click); shown in popup windows. */
export const PlayerNoteEditor: React.FC<{ name: string }> = ({ name }) => {
  const { tr } = useI18n();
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
      <div className="pd-note-swatches" role="group" aria-label={tr('Метка игрока', 'Player tag')}>
        {NOTE_COLORS.map((c) => {
          const on = note?.color === c.id;
          const label = on ? tr('Снять метку', 'Remove tag') : `${tr('Метка', 'Tag')}: ${tr(c.ru, c.id)}`;
          return (
            <button
              key={c.id}
              type="button"
              className={`pd-note-swatch${on ? ' is-on' : ''}`}
              style={{ background: c.css }}
              title={label}
              aria-label={label}
              aria-pressed={on}
              onClick={() => void save(on ? null : c.id, text)}
            />
          );
        })}
      </div>
      <textarea
        className="pd-note-text"
        rows={1}
        placeholder={tr(`Заметка о ${key}…`, `Note on ${key}…`)}
        aria-label={tr('Заметка об игроке', 'Player note')}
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
