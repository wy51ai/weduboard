import { importLessons } from '../creation/api';
import { SUBJECT_IDS, SUBJECTS, subjectOf } from '../subjects/subjects';
import { useEffect, useRef, useState } from 'react';
import { db, type BoardSummary } from '../persistence/storage';
import { createBoard, normalizeBoard, switchToBoard } from '../persistence/autosave';
import { store } from '../board/store';
import { useStore } from '../board/useStore';
import { uid } from '../lib/id';
import { resetPapers } from '../exam/paperStore';
import { collectGarbage, readAssetBlob } from '../images/assets';
import { tidyAll } from '../cards/arrange';
import { exportBackup, importBackupAssets } from '../images/backup';
import { downloadBlob } from '../export/download';
import { cardsAssetIds } from '../figures/model';
import { ui, useUi } from './uiStore';
import { Switch } from './controls';
import { askChoice, askConfirm } from './ChoiceDialog';
import { prefs } from '../ai/genSession';
import { fillKnowledge, knowledgeFilling, missingKnowledgeCount } from '../ai/knowledgeOps';
import { SegGroup } from './Segmented';
import { getDesktopBridge } from '../harness/desktopBridge';

export interface MenuAction {
  label: string;
  hint?: string;
  onClick: () => void;
  disabled?: boolean;
}

interface Props {
  onClose: () => void;
  penOnly: boolean;
  onPenOnly: (v: boolean) => void;
  showLinks: boolean;
  onShowLinks: (v: boolean) => void;
  exportActions: MenuAction[];
  notify: (msg: string, kind?: 'info' | 'error') => void;
  onBackup: () => void;
  onTutorial: () => void;
  onExam: () => void;
  onTree: () => void;
}

function fmt(t: number) {
  const d = new Date(t);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function Menu({ onClose, penOnly, onPenOnly, showLinks, onShowLinks, exportActions, notify, onBackup, onTutorial, onExam, onTree }: Props) {
  const [boards, setBoards] = useState<BoardSummary[]>([]);
  const [projectorOpen, setProjectorOpen] = useState(false);
  const desktopBridge = getDesktopBridge();
  const u = useUi();
  const [reviewRec, setReviewRec] = useState(prefs.reviewRecognition());
  const title = useStore((s) => s.board.title);
  const subject = useStore((s) => s.board.subject);
  const currentId = useStore((s) => s.board.id);
  const fileRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const refresh = () => db.listBoards().then(setBoards).catch(() => setBoards([]));
  useEffect(() => {
    refresh();
  }, [currentId]);

  useEffect(() => {
    if (!desktopBridge?.getProjectorState) return;
    void desktopBridge.getProjectorState().then((s) => setProjectorOpen(s.open)).catch(() => undefined);
    return desktopBridge.onProjectorChanged?.((s) => setProjectorOpen(s.open));
  }, [desktopBridge]);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('[data-menu-toggle]')) return;
      if (panelRef.current && !panelRef.current.contains(t)) onClose();
    };
    const t = setTimeout(() => document.addEventListener('pointerdown', onDown), 0);
    return () => {
      clearTimeout(t);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [onClose]);

  const backup = async () => {
    let json: string;
    try {
      json = await exportBackup(store.board, readAssetBlob);
    } catch (e) {
      notify(`导出备份失败：${e instanceof Error ? e.message : String(e)}`, 'error');
      return;
    }
    const blob = new Blob([json], { type: 'application/json' });
    await downloadBlob(blob, `${store.board.title || '板书'}.weduboard.json`);
  };

  const restoreHistory = async () => {
    let list: Awaited<ReturnType<typeof db.boardHistory>>;
    try {
      list = await db.boardHistory(store.board.id);
    } catch (e) {
      notify(`读取历史版本失败：${e instanceof Error ? e.message : String(e)}（需要服务器在线）`, 'error');
      return;
    }
    if (!list.length) {
      notify('这块板书还没有较早的版本（保存后约每 5 分钟留一份）');
      return;
    }
    const v = await askChoice({
      title: '恢复较早的版本',
      message: '选一个版本，恢复为一块新板书（当前板书不变）：',
      options: list.slice(0, 12).map((h) => ({ value: String(h.id), label: `${fmt(h.savedAt)} · ${h.title || '未命名板书'}${h.reason === 'import' ? '（导入前）' : ''}` })),
    });
    if (!v) return;
    try {
      const b = normalizeBoard(await db.historyBoard(store.board.id, Number(v)));
      const copy = { ...b, id: uid('b_'), title: `${b.title}（${fmt(list.find((h) => String(h.id) === v)!.savedAt)} 的版本）`, updatedAt: Date.now() };
      await db.putBoard(copy);
      await switchToBoard(copy.id);
      notify('已把历史版本恢复为一块新板书');
      onClose();
    } catch (e) {
      notify(`恢复失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  };

  const importBackup = async (f: File) => {
    try {
      const raw = JSON.parse(await f.text()) as Record<string, unknown>;
      // 备份中的插图（data URL）先写入本机资源库，再写板书；assets 字段不进入板书记录
      const { assets, lessons, ...boardRaw } = raw ?? {};
      const skipped = await importBackupAssets(assets);
      const b = normalizeBoard(boardRaw);
      await importLessons(b, lessons);
      const copy = { ...b, id: uid('b_'), title: `${b.title}（导入）`, updatedAt: Date.now() };
      await db.putBoard(copy);
      await switchToBoard(copy.id);
      notify(skipped ? `已导入备份为新板书（${skipped} 张图片数据无效，已跳过）` : '已导入备份为新板书');
      onClose();
    } catch (e) {
      notify(`导入失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  };

  return (
    <div className="menu" ref={panelRef} role="dialog" aria-label="菜单">
      <section>
        <label className="menu-title">
          <span>板书名称</span>
          <input value={title} maxLength={60} onChange={(e) => store.setTitle(e.target.value)} />
        </label>
        <div className="menu-title">
          <span>学科</span>
          <SegGroup role="radiogroup" aria-label="本板书学科">
            {SUBJECT_IDS.map((id) => (
              <button
                key={id}
                role="radio"
                aria-checked={subject === id}
                className={subject === id ? 'is-on' : ''}
                onClick={() => {
                  if (subject === id) return;
                  store.setSubject(id);
                  notify(`本板书改为${SUBJECTS[id].label}：之后出题、识别、知识点目录与作图都按${SUBJECTS[id].label}（已有题卡不变）`);
                }}
              >
                {SUBJECTS[id].label}
              </button>
            ))}
          </SegGroup>
        </div>
      </section>
      <section>
        <h4>板书列表</h4>
        <div className="menu-boards">
          {boards.map((b) => (
            <div key={b.id} className={`menu-board ${b.id === currentId ? 'is-current' : ''}`}>
              <button
                className="menu-board-open"
                disabled={b.id === currentId}
                onClick={() => switchToBoard(b.id).then(onClose).catch((e) => notify(String(e), 'error'))}
              >
                <span>{b.title || '未命名板书'}</span>
                <small>
                  {SUBJECTS[subjectOf(b.subject)].label} · {fmt(b.updatedAt)} · {b.elementCount} 笔 · {b.cardCount} 题
                </small>
              </button>
              {b.id !== currentId && (
                <button
                  className="link-btn danger"
                  onClick={async () => {
                    const ok = await askConfirm({
                      title: '删除板书',
                      message: `确定删除板书「${b.title || '未命名板书'}」？此操作不可恢复。`,
                      confirmLabel: '删除',
                      danger: true,
                    });
                    if (!ok) return;
                    await db.deleteBoard(b.id);
                    refresh();
                    // 清理只被这块板书引用的图片（当前板书、撤销历史中用到的图片都保留）
                    collectGarbage([...store.sessionElements().flatMap((el) => (el.kind === 'image' ? [el.assetId] : [])), ...cardsAssetIds(store.board.cards)]).catch(() => undefined);
                  }}
                >
                  删除
                </button>
              )}
            </div>
          ))}
        </div>
        <div className="menu-new">
          <span>新建板书</span>
          {SUBJECT_IDS.map((id) => (
            <button key={id} className="btn-plain btn-sm" onClick={() => createBoard(undefined, id).then(onClose)} title={`新建${SUBJECTS[id].label}板书：出题默认参数、识别、知识点目录、作图图元按${SUBJECTS[id].label}`}>
              ＋ {SUBJECTS[id].label}
            </button>
          ))}
        </div>
      </section>
      <section>
        <button className="menu-item" onClick={onExam}>
          组卷工作台<small>全屏：左侧拖题、中间排大纲与分值、右侧实时纸面（A4/A3/B4/8开…），导出学生版/教师版 PDF（只存本机）</small>
        </button>
        <button
          className="menu-item"
          onClick={() => {
            const n = tidyAll();
            notify(n ? `已整理 ${n} 张题卡（右键空白处可「撤销整理」）` : '题卡已经很整齐了');
            onClose();
          }}
        >
          整理题卡布局<small>每段原题一组，题卡按层排成整齐的列，互不重叠；会移动所有题卡（可撤销整理）</small>
        </button>
        <button className="menu-item" onClick={() => (ui.openCompose({}), onClose())}>
          按知识点出题<small>不需要板书原题：选知识点（本板已有的、内置 K12 目录）直接出题；也可以选几道题融合成综合题</small>
        </button>
        <button
          className="menu-item"
          disabled={!missingKnowledgeCount() || knowledgeFilling()}
          onClick={() => {
            onClose();
            void fillKnowledge(null, notify);
          }}
        >
          补全知识点<small>{missingKnowledgeCount() ? `为 ${missingKnowledgeCount()} 张还没有知识点的题卡推断知识点（AI，只发题干与选项）` : '所有题卡都已有知识点'}</small>
        </button>
        <button className="menu-item" onClick={onTree}>
          题目树<small>查看每道题的父题与子题，回到白板题卡，从任一道题继续分叉出题</small>
        </button>
        <button className="menu-item" onClick={onTutorial}>
          演示教程<small>体验出题、组卷、题库和知识点，不改动当前板书</small>
        </button>
      </section>
      {desktopBridge && (
        <section>
          <h4>桌面课堂套件</h4>
          <button
            className="menu-item"
            onClick={async () => {
              const res = await desktopBridge.toggleProjector?.();
              if (res) {
                setProjectorOpen(res.open);
                notify(
                  res.open
                    ? res.externalDisplay
                      ? '已在副屏开启纯净学生投屏（主屏保留答案与教研控场）'
                      : '已开启独立学生投屏窗口（可拖至投影仪屏幕）'
                    : '已关闭副屏学生投屏窗口',
                );
              }
              onClose();
            }}
          >
            {projectorOpen ? '关闭副屏学生投屏' : '开启副屏纯净学生投屏'}
            <small>主屏保留答案解析与教研编排台，副屏实时同步画布且严格屏蔽答案</small>
          </button>
          <button
            className="menu-item"
            onClick={async () => {
              onClose();
              const res = await desktopBridge.quickGrab?.();
              if (res && !res.ok && res.message) {
                notify(res.message, 'error');
              }
            }}
          >
            一键抓题入板（⌘⇧X / Ctrl+Shift+X）
            <small>优先读取系统剪贴板截图（如从 PPT/PDF 框选复制），无剪贴板图则截取当前屏幕</small>
          </button>
        </section>
      )}
      <section>
        <h4>导出</h4>
        {exportActions.map((a) => (
          <button key={a.label} className="menu-item" disabled={a.disabled} onClick={a.onClick}>
            {a.label}
            {a.hint && <small>{a.hint}</small>}
          </button>
        ))}
        <button className="menu-item" onClick={() => void restoreHistory()}>
          历史版本…<small>服务器为每块板书保留最近 30 个较早的保存（约每 5 分钟一份），可恢复为新板书</small>
        </button>
        <button className="menu-item" onClick={() => { onClose(); onBackup(); }}>
          数据备份与迁移…<small>换电脑时，导出或导入全部教学数据</small>
        </button>
        <button className="menu-item" onClick={() => void backup()}>
          仅导出当前板书
        </button>
        <button className="menu-item" onClick={() => fileRef.current?.click()}>
          导入单份板书
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".json,application/json"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) importBackup(f);
            e.target.value = '';
          }}
        />
      </section>
      <section>
        <h4>设置与教研护栏</h4>
        <button className="menu-item" onClick={() => (ui.openSettings('models'), onClose())}>
          AI 模型与三槽位路由…<small>零配置接入云端兼容接口或本机 Ollama；识图、命题、盲算分槽路由</small>
        </button>
        <button className="menu-item" onClick={() => (ui.openSettings('contexts'), onClose())}>
          教学进度与超纲护栏…<small>设置教材章节边界与严禁超纲解法，Verifier 自动拦截修题</small>
        </button>
        <Switch checked={penOnly} onChange={onPenOnly} label="仅笔书写" hint="手指只用于平移和缩放（检测到触控笔后自动开启）" />
        <Switch checked={showLinks} onChange={onShowLinks} label="显示题卡与板书、课件的连线" />
        <Switch checked={u.showAnswers} onChange={ui.setShowAnswers} label="备课时题卡默认展开答案" hint="默认折叠：避免不开投屏直接在一体机上讲题时学生看到答案。投屏时答案永远不直接显示（只能揭示已核对题或按住查看）" />
        <Switch checked={reviewRec} onChange={(v) => (prefs.setReviewRecognition(v), setReviewRec(v))} label="识别后先停下来核对" hint="默认：识别没有不确定项时直接生成；打开后每次都先在画布上核对再继续" />
        <button
          className="menu-item danger"
          onClick={async () => {
            const ok = await askConfirm({
              title: '清空全部数据',
              message: '清空服务器数据库里的所有板书、题卡、图片、快照与试卷（以及本机缓存）？此操作不可恢复。建议先复制一份数据库文件或导出备份。',
              confirmLabel: '确认清空',
              danger: true,
            });
            if (!ok) return;
            try {
              await db.clearAll();
            } catch (e) {
              notify(`清空失败：${e instanceof Error ? e.message : String(e)}（服务器需要在线才能清空，数据未改动）`, 'error');
              return;
            }
            resetPapers();
            await createBoard();
            notify('已清空全部数据');
            onClose();
          }}
        >
          清空全部数据<small>服务器数据库与本机缓存；需要服务器在线</small>
        </button>
      </section>
      <section>
        <h4>关注与关于</h4>
        <button className="menu-item" onClick={() => (ui.openSettings('about'), onClose())}>
          关注作者与交流群…<small>X (@akokoi1) · 小红书 · 微信公众号 · 加微信入教学AI交流群 · 许可与联系</small>
        </button>
      </section>
    </div>
  );
}
