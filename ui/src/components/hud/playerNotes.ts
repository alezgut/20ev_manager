import { useEffect, useState } from 'react';
import { api, type PlayerNote, type PlayerNoteColor } from '../../api/client';

/** Colour tags and their swatch colours (same order as on the server). */
export const NOTE_COLORS: { id: PlayerNoteColor; css: string; ru: string }[] = [
  { id: 'red', css: '#ef4444', ru: 'красный' },
  { id: 'orange', css: '#f59e0b', ru: 'оранжевый' },
  { id: 'yellow', css: '#facc15', ru: 'жёлтый' },
  { id: 'green', css: '#22c55e', ru: 'зелёный' },
  { id: 'blue', css: '#3b82f6', ru: 'синий' },
  { id: 'purple', css: '#a855f7', ru: 'фиолетовый' },
];

export function noteColorCss(c: PlayerNoteColor | undefined | null): string | undefined {
  return NOTE_COLORS.find((x) => x.id === c)?.css;
}

const ROOM_SUFFIX = /\s+\((Winamax|PokerStars|GGPoker|iPoker|888|ClubGG)\)\s*$/i;
/** Winamax incognito names: `Incognito 3` (everybody at seat 3) and `Incognito 3-riHp` (one sitting). */
const INCOGNITO_NAME = /^Incognito \d+(-\S+)?$/;

/**
 * Nickname used as the note key: a trailing " (Room)" from subject labels is dropped.
 * Empty (no note) for Winamax incognito names: they never identify the player again.
 */
export function noteKey(name: string | null | undefined): string {
  const raw = (name ?? '').trim();
  const room = ROOM_SUFFIX.exec(raw)?.[1];
  const key = raw.replace(ROOM_SUFFIX, '').trim();
  if (INCOGNITO_NAME.test(key) && (!room || room.toLowerCase() === 'winamax')) return '';
  return key;
}

// One shared store per window: the HUD overlay, the replayer and popup windows each poll it.
let notes: Record<string, PlayerNote> = {};
const subs = new Set<(n: Record<string, PlayerNote>) => void>();
let timer: number | null = null;
const POLL_MS = 8000;

function emit(next: Record<string, PlayerNote>) {
  notes = next;
  subs.forEach((f) => f(notes));
}

export function refreshNotes(): void {
  api
    .playerNotes()
    .then((r) => emit(r.notes ?? {}))
    .catch(() => {});
}

/** Saves the colour tag and, when `text` is given, the note text (omitted: the text is kept). */
export async function savePlayerNote(name: string, color: PlayerNoteColor | null, text?: string): Promise<void> {
  const key = noteKey(name);
  if (!key) return;
  const r = await api.putPlayerNote(key, color, text);
  emit(r.notes ?? {});
}

export function usePlayerNotes(): Record<string, PlayerNote> {
  const [state, setState] = useState(notes);
  useEffect(() => {
    subs.add(setState);
    if (subs.size === 1) {
      refreshNotes();
      timer = window.setInterval(refreshNotes, POLL_MS);
    } else {
      setState(notes);
    }
    return () => {
      subs.delete(setState);
      if (subs.size === 0 && timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
  }, []);
  return state;
}
