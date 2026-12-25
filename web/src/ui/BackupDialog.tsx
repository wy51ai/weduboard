import { useEffect, useRef, useState } from 'react';
import { flushPaper } from '../exam/paperStore';
import { downloadBlob } from '../export/download';
import { getDesktopBridge } from '../harness/desktopBridge';
import { getShellBridge } from '../harness/shellBridge';
import { request } from '../persistence/api';
import { flushAutosave, persistAllowed } from '../persistence/autosave';
import { flush, syncStatus } from '../persistence/storage';

type Counts = Record<string, number>;
function summary(c: Counts) {
  return `${c.boards} 块板书、${c.papers} 份试卷、${c.bank_questions} 道题、${c.knowledge_library} 个知识点、${c.assets} 张图片、${c.creation_versions ?? 0} 个课件版本`;
}

export function BackupDialog({ onClose, saveFailed }: { onClose: () => void; saveFailed: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const failed = useRef(saveFailed);
  useEffect(() => { failed.current = saveFailed; }, [saveFailed]);
  const [preview, setPreview] = useState<{ file: File; text: string }>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [done, setDone] = useState(false);
  const desktop = !!getDesktopBridge();
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  async function run(label: string, action: () => Promise<void>) {
    setError('');
    setMessage('');
    setBusy(label);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败，请重试。');
    } finally {
      setBusy('');
    }
  }

  async function sync() {
    if (!persistAllowed()) throw new Error('请等待本机板书读取成功后再操作。');
    await flushAutosave();
    await flushPaper();
    await flush();
    const status = syncStatus.get();
    if (status.pending || status.mode !== 'online' || failed.current) throw new Error('还有内容未保存，请检查连接和保存状态后重试。');
  }

  async function backup() {
    await sync();
    if (desktop) {
      const res = await request('/backup/save', { method: 'POST', timeoutMs: 600000 });
      const result = await res.json();
      if (result.canceled) return;
      if (!result.ok) throw new Error(result.message || '保存失败，请重试。');
      setMessage(`备份已保存到 ${result.path}`);
    } else {
      const res = await request('/backup', { timeoutMs: 120000 });
      await downloadBlob(await res.blob(), `WeduBoard-${new Date().toISOString().replace(/:/g, '-')}.backup.json`);
      setMessage(
        getShellBridge()
          ? '请在分享面板中选择存储位置（如「文件」），或 AirDrop 到电脑。'
          : '已发起下载。请在下载目录中确认备份文件，再复制到新电脑。',
      );
    }
  }

  async function inspect(file: File) {
    if (file.size > 500000000) throw new Error('目前支持 500 MB 以内的备份。');
    try {
      const { payload } = JSON.parse(await file.text());
      if (payload?.format !== 'weduboard-v1') throw new Error();
      const counts: Counts = {};
      for (const key of ['boards', 'papers', 'bank_questions', 'knowledge_library', 'assets']) {
        if (!Array.isArray(payload.tables[key])) throw new Error();
        counts[key] = payload.tables[key].length;
      }
      counts.creation_versions = payload.tables.creation_versions?.length ?? 0;
      setPreview({ file, text: summary(counts) });
    } catch {
      throw new Error('无法识别备份。请选择“导出全部数据”生成的文件。单份板书请从“更多”中导入。');
    }
  }

  async function restore(file: File) {
    await sync();
    const res = await request('/backup', {
      method: 'POST', body: file, contentType: 'application/json', headers: { 'X-Confirm': 'merge-backup' }, timeoutMs: 180000,
    });
    const { added, skipped } = await res.json();
    setMessage(`新增 ${summary(added)}。${skipped ? `已跳过 ${skipped} 条已有或关联记录。` : ''}`);
    setDone(true);
  }

  const close = () => done ? location.reload() : onClose();
  return (
    <dialog className="choice-dialog backup-dialog" ref={dialog} aria-labelledby="backup-title"
      onKeyDown={e => e.stopPropagation()} onCancel={e => { e.preventDefault(); if (!busy) close(); }}>
      <h3 id="backup-title">{done ? '导入完成' : preview ? '确认导入数据？' : '数据备份与迁移'}</h3>
      {!done && (preview ? <>
        <p><strong>{preview.file.name}</strong></p>
        <p>备份包含 {preview.text}。</p>
        <p>只添加新记录。同一份板书或试卷在两台电脑上都有改动时，保留本机版本。请只导入可信来源的备份。</p>
      </> : <>
        <p><strong>旧电脑</strong>　导出全部数据，把备份文件复制到 U 盘或新电脑。</p>
        <p><strong>新电脑</strong>　在这里点“导入数据”，选择备份文件，核对后确认。</p>
        <p>包含板书及历史、互动课件与版本、试卷、题库、图片、知识点与图谱、教学护栏和自定义技能。备份未加密，请妥善保管。模型和 API 密钥需在新电脑上重新配置。</p>
      </>)}
      <p role="status" className={error ? 'danger' : ''}>{busy || error || message}</p>
      <input hidden ref={picker} type="file" accept=".json,application/json" onChange={e => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (file) void run('正在读取备份…', () => inspect(file));
      }} />
      <div className="actions">
        {done ? <button className="btn-primary btn-sm" onClick={close}>刷新并查看</button> : <>
          <button className="btn-ghost btn-sm" disabled={!!busy} onClick={close}>取消</button>
          {preview ? <button className="btn-primary btn-sm" disabled={!!busy} onClick={() => void run('正在校验并导入…', () => restore(preview.file))}>确认导入</button> : <>
            <button className="btn-plain btn-sm" disabled={!!busy} onClick={() => picker.current?.click()}>导入数据</button>
            <button className="btn-primary btn-sm" disabled={!!busy} onClick={() => void run(desktop ? '请选择保存文件夹…' : '正在生成备份…', backup)}>导出全部数据</button>
          </>}
        </>}
      </div>
    </dialog>
  );
}
