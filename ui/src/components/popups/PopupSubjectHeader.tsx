import React, { useEffect, useState } from 'react';
import { api } from '../../api/client';
import type { SubjectInfoResponse, SubjectSpec } from '../../api/types';
import { useI18n } from '../../i18n';
import { fmtInt } from '../../utils/format';
import { getUiPref, setUiPref } from '../../utils/uiPrefs';
import { ChevronDown } from 'lucide-react';

const NICKS_OPEN_PREF = 'popups.subjectNicksOpen';

function fmtDate(ts: number | null): string {
  if (ts == null || ts <= 0) return '';
  const d = new Date(ts > 1e12 ? ts : ts * 1000);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${dd}.${mm}.${String(d.getFullYear()).slice(2)}`;
}

function fmtAbi(cents: number | null): string | null {
  if (cents == null || !Number.isFinite(cents)) return null;
  const usd = cents / 100;
  return usd >= 100 ? `$${Math.round(usd)}` : `$${usd.toFixed(2)}`;
}

const ROOM_NAMES: Record<string, string> = {
  pokerstars: 'PokerStars',
  wpn: 'WPN',
  winamax: 'Winamax',
  ggpoker: 'GGPoker',
  gg: 'GGPoker',
  ipoker: 'iPoker',
  partypoker: 'partypoker',
  '888poker': '888poker',
  chico: 'Chico',
  ipoker2: 'iPoker',
};

function roomName(room: string): string {
  const key = room.trim().toLowerCase();
  return ROOM_NAMES[key] ?? (room ? room[0].toUpperCase() + room.slice(1) : '');
}

/** Who the popup is about: name, nicknames with rooms and hands, period, tournaments, ABI. */
export const PopupSubjectHeader: React.FC<{
  subject: SubjectSpec;
  dbPath?: string | null;
  refreshKey?: string | number;
}> = ({ subject, dbPath = null, refreshKey }) => {
  const { tr } = useI18n();
  const [info, setInfo] = useState<SubjectInfoResponse | null>(null);
  const [nicksOpen, setNicksOpen] = useState<boolean>(() => getUiPref<boolean>(NICKS_OPEN_PREF, true));
  const toggleNicks = () => {
    const next = !nicksOpen;
    setNicksOpen(next);
    setUiPref(NICKS_OPEN_PREF, next);
  };
  const subjectKey = JSON.stringify(subject);
  const relevant = subject.kind === 'player' || subject.kind === 'alias';

  useEffect(() => {
    if (!relevant) {
      setInfo(null);
      return;
    }
    const ac = new AbortController();
    api
      .popupSubjectInfo({ subject, db_path: dbPath }, ac.signal)
      .then((res) => {
        if (!ac.signal.aborted) setInfo(res);
      })
      .catch(() => {
        if (!ac.signal.aborted) setInfo(null);
      });
    return () => ac.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subjectKey, dbPath, refreshKey, relevant]);

  if (!relevant || !info || info.kind === 'other') return null;

  const abi = fmtAbi(info.abi_usd_cents);
  const from = fmtDate(info.first_ts);
  const to = fmtDate(info.last_ts);
  const single = info.members.length === 1 ? info.members[0] : null;
  const facts: Array<[string, string]> = [[fmtInt(info.hands), tr('рук', 'hands')]];
  if (info.tournaments > 0) facts.push([fmtInt(info.tournaments), tr('турниров', 'tournaments')]);
  if (abi) facts.push([abi, 'ABI']);

  return (
    <header className="pop-subject" aria-label={tr('Игрок', 'Player')}>
      <div className="pop-subject-main">
        <span className="pop-subject-name" title={info.label}>
          {info.name}
        </span>
        {single ? (
          <span className="pop-subject-room">{roomName(single.room)}</span>
        ) : (
          <button
            type="button"
            className={`pop-subject-room pop-subject-toggle${nicksOpen ? ' open' : ''}`}
            onClick={toggleNicks}
            aria-expanded={nicksOpen}
            title={nicksOpen ? tr('Скрыть список ников', 'Hide nick list') : tr('Показать список ников', 'Show nick list')}
          >
            {tr('алиас', 'alias')} · {info.members.length} {tr('ников', 'nicks')}
            <ChevronDown className="pop-subject-chevron" size={13} strokeWidth={2.4} aria-hidden />
          </button>
        )}
        <span className="pop-subject-facts">
          {facts.map(([v, l]) => (
            <span key={l} className="pop-subject-fact">
              <b>{v}</b> {l}
            </span>
          ))}
          {from ? (
            <span className="pop-subject-fact pop-subject-period">
              {from === to ? from : `${from} – ${to}`}
            </span>
          ) : null}
        </span>
      </div>
      {!single && nicksOpen && info.members.length > 0 ? (
        <ul className="pop-subject-nicks">
          {info.members.map((m) => (
            <li
              key={m.player_id}
              className={`pop-subject-nick${m.hands === 0 ? ' empty' : ''}`}
              title={
                m.first_ts
                  ? `${fmtDate(m.first_ts)} – ${fmtDate(m.last_ts)}${
                      m.tournaments ? ` · ${fmtInt(m.tournaments)} ${tr('турниров', 'tournaments')}` : ''
                    }`
                  : tr('нет рук в этой базе', 'no hands in this database')
              }
            >
              <span className="pop-subject-nick-name">{m.name}</span>
              <span className="pop-subject-nick-room">{roomName(m.room)}</span>
              <span className="pop-subject-nick-hands">{fmtInt(m.hands)}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </header>
  );
};
