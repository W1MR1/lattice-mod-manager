import { useState } from 'react';
import { Camera, History, Trash2, Undo2 } from 'lucide-react';
import { api } from '../api';
import { ago, plural } from '../format';
import { useActive, useUI } from '../store';
import { Empty, Modal } from '../components/ui';
import type { Snapshot } from '../../shared/types';
import { t } from '../../shared/i18n';
import { snapshotDiff } from '../../shared/snapshot';

export function Snapshots() {
  const { state, profile, game } = useActive();
  const run = useUI((s) => s.run);
  const [confirm, setConfirm] = useState<Snapshot | null>(null);
  if (!state || !profile) return null;
  const preview = confirm && snapshotDiff(confirm, profile);
  const list = state.snapshots.filter((s) => s.profileId === profile.id);

  return (
    <div className="content">
      <div className="screen">
        <div className="toolbar">
          <span className="muted">
            <b style={{ color: 'var(--text-1)' }}>{t('Снимки профиля «{0}» · {1}', profile.name, game?.name ?? '')}</b>
            <br />
            {t('Снимок делается сам перед каждым изменением. Откат возвращает моды, версии, правила и коллекции и заново разворачивает игру.')}
          </span>
          <span className="grow" />
          <button className="btn" onClick={() => run(() => api.snapshot(profile.id, t('Снимок вручную')), t('Снимок сохранён'))}>
            <Camera size={15} /> {t('Сделать снимок')}
          </button>
        </div>
        <div className="screen-scroll">
          {list.length === 0 ? (
            <Empty icon={<History size={32} color="var(--text-3)" />} title={t("Снимков пока нет")} text={t("Они появятся при первой установке, обновлении или удалении.")} />
          ) : (
            <div className="timeline">
              {list.map((s) => {
                const d = snapshotDiff(s, profile);
                const changes = [
                  d.added.length + d.removed.length + d.changed.length > 0 && t('сейчас: +{0} −{1} ~{2}', d.added.length, d.removed.length, d.changed.length),
                  d.rules && t('Правила порядка'),
                  d.collections && t('Коллекции'),
                ].filter(Boolean);
                const same = changes.length === 0;
                return (
                  <div key={s.id} className="card snap">
                    <div className="grow" style={{ minWidth: 0 }}>
                      <b className="ellipsis" style={{ display: 'block' }}>
                        {s.label}
                      </b>
                      <span className="faint">
                        {ago(s.createdAt)} · {plural(Object.keys(s.mods).length, 'мод', 'мода', 'модов')}
                      </span>
                    </div>
                    <span className="muted mono" style={{ fontSize: 'var(--fs-sm)' }}>
                      {same ? t('совпадает с текущим') : changes.join(' · ')}
                    </span>
                    <button className="btn sm" disabled={same} onClick={() => setConfirm(s)}>
                      <Undo2 size={13} /> {t('Откатить')}
                    </button>
                    <button className="btn sm ghost icon" aria-label={t("Удалить снимок")} onClick={() => run(() => api.deleteSnapshot(s.id))}>
                      <Trash2 size={13} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
      {confirm && (
        <Modal
          title={t("Откатить профиль?")}
          sub={t('К состоянию «{0}» ({1}). Текущее состояние сохранится отдельным снимком.', confirm.label, ago(confirm.createdAt))}
          size="sm"
          onClose={() => setConfirm(null)}
          foot={
            <>
              <span className="grow" />
              <button className="btn ghost" onClick={() => setConfirm(null)}>
                {t('Отмена')}
              </button>
              <button
                className="btn primary"
                onClick={async () => {
                  await run(() => api.rollback(confirm.id));
                  setConfirm(null);
                }}
              >
                {t('Откатить')}
              </button>
            </>
          }
        >
          {preview && <ul>
            {preview.added.map((key) => <li key={key}>− {profile.mods[key].title}</li>)}
            {preview.removed.map((key) => <li key={key}>+ {confirm.mods[key].title}</li>)}
            {preview.changed.map((key) => <li key={key}>~ {confirm.mods[key].title}</li>)}
            {preview.rules && <li>{t('Правила порядка')}</li>}
            {preview.collections && <li>{t('Коллекции')}</li>}
          </ul>}
        </Modal>
      )}
    </div>
  );
}
