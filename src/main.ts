import {
	FileView,
	MarkdownView,
	Notice,
	Plugin,
	TFile,
	debounce,
	getFrontMatterInfo,
	moment,
} from 'obsidian';
import type { Editor, Events, TAbstractFile, WorkspaceLeaf } from 'obsidian';
import {
	DEFAULT_SETTINGS,
	DailyLoggingSettingTab,
	parseExtensions,
	parseWeekdays,
} from './settings';
import type { DailyLoggingSettings } from './settings';
import {
	NO_DAILY_NOTES_MESSAGE,
	adjacentDailyNote,
	appendLine,
	dailyNoteDate,
	getDailyNotes,
	getOrCreateDailyNote,
	isDailyNote,
	reportError,
	updateDailyNote,
} from './daily-notes';
import type { DailyNotesInstance, LoggedLine } from './daily-notes';
import {
	dayBoundary,
	firstOpenBlock,
	firstOpenItem,
	insertUnderHeading,
	isBlank,
	isEmptyItem,
	logicalDate,
	openSteps,
	parseTime,
	parseTimeSlots,
	resolvePlacement,
} from './time-slots';
import type { Weekdays } from './time-slots';
import {
	GROUP_SKIPPED,
	PROP_DATE_FORMAT,
	PROP_DAY_FORMAT,
	UNKNOWN_TIME,
	effectiveScheduled,
	formatDuration,
	groupOf,
	isHolidayToday,
	isRunning,
	isSkippedToday,
	isVisible,
	orderTasks,
	readTask,
	scheduledDay,
} from './task';
import type { Moment, TaskContext, TaskDate, TaskEntry, TaskPropNames } from './task';
import { TaskView, VIEW_TYPE_TASKS } from './task-view';
import { fetchCalendarEvents, syncCalendarEvents } from './calendar';
import {
	InterruptionModal,
	LinkModal,
	SkipWarningModal,
	SleepConfirmModal,
	findLinks,
} from './link-modal';
import type { FoundLink, InterruptionKind } from './link-modal';
import { registerCli } from './cli';
import { isOnSide, routeOpenFile } from './tiles';
import type { Side } from './tiles';

/** 作成から何ミリ秒以内に開かれたら記録するか */
const OPEN_WINDOW_MS = 5000;

export default class DailyLoggingPlugin extends Plugin {
	settings!: DailyLoggingSettings;

	/** 追記を1件ずつ順番に処理するためのキュー */
	private queue: Promise<void> = Promise.resolve();

	/** 作成されたが、まだ開かれていないファイル（パス → 作成時刻） */
	private pending = new Map<string, Moment>();

	/** 葉ごとに、最後に表示したファイルのパス（タブの切り替えと、新しく開いたのを区別するため） */
	private shownFiles = new WeakMap<WorkspaceLeaf, string>();

	/** 新規ファイルの記録で、デイリーノートが使えないことをすでに知らせたか */
	private warnedNoDailyNotes = false;

	/** 予定を取得している最中か（重ねて動かさないため） */
	private calendarBusy = false;

	/** 開いているタスク一覧をすべて描き直す（設定の入力中は何度も呼ばれるので、まとめて行う） */
	requestTaskViewRefresh = debounce(
		() => {
			for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_TASKS)) {
				if (leaf.view instanceof TaskView) leaf.view.render();
			}
		},
		300,
		true,
	);

	async onload() {
		await this.loadSettings();
		this.addSettingTab(new DailyLoggingSettingTab(this.app, this));
		this.registerView(VIEW_TYPE_TASKS, (leaf) => new TaskView(leaf, this));
		this.register(routeOpenFile(this.app, (file) => this.sideOf(file)));
		registerCli(this);
		this.addRibbonIcon('list-checks', 'Open task list', () => {
			void this.activateTaskView();
		});
		this.addCommand({
			id: 'open-task-list',
			name: 'Open task list',
			callback: () => {
				void this.activateTaskView();
			},
		});
		this.addCommand({
			id: 'start-task',
			name: 'Start task',
			checkCallback: (checking) => this.taskCommand(checking, false, (f) => this.startTask(f)),
		});
		this.addCommand({
			id: 'end-task',
			name: 'End task',
			checkCallback: (checking) => this.taskCommand(checking, true, (f) => this.endTask(f)),
		});
		this.addCommand({
			id: 'interrupt-task',
			name: 'Interrupt task',
			checkCallback: (checking) => this.taskCommand(checking, true, (f) => this.interruptTask(f)),
		});
		this.addCommand({
			id: 'skip-task',
			name: 'Skip task',
			checkCallback: (checking) => this.taskCommand(checking, false, (f) => this.skipTask(f)),
		});
		this.addCommand({
			id: 'forgot-start-task',
			name: 'Forgot to start task',
			checkCallback: (checking) =>
				this.taskCommand(checking, false, (f) => this.forgotStartTask(f)),
		});
		this.addCommand({
			id: 'forgot-end-task',
			name: 'Forgot to end task',
			checkCallback: (checking) => this.taskCommand(checking, true, (f) => this.forgotEndTask(f)),
		});
		this.addCommand({
			id: 'done-task',
			name: 'Mark task as already done',
			checkCallback: (checking) => this.taskCommand(checking, false, (f) => this.doneTask(f)),
		});
		this.addCommand({
			id: 'log-interruption',
			name: 'Log an interruption',
			callback: () => this.openInterruptionModal(),
		});
		this.addCommand({
			id: 'go-to-bed',
			name: 'Go to bed',
			callback: () => {
				void this.confirmBedtime().catch(reportError);
			},
		});
		this.addCommand({
			id: 'fetch-calendar-events',
			name: 'Fetch calendar events',
			checkCallback: (checking) => {
				if (!this.calendarConfig()) return false;
				if (!checking) void this.fetchCalendar();
				return true;
			},
		});

		// Vault の読み込み時には、既存のすべてのファイルについて create が発生するため、
		// レイアウトの準備が終わってから登録する
		this.app.workspace.onLayoutReady(() => {
			const { vault, workspace } = this.app;
			this.registerEvent(vault.on('create', (file) => this.handleCreate(file)));
			this.registerEvent(workspace.on('file-open', (file) => this.handleOpen(file)));
			this.registerEvent(workspace.on('file-open', (file) => this.moveCursorToEnd(file)));
			// Templater のイベントは Workspace の型にないので、Events として登録する
			const events: Events = workspace;
			this.registerEvent(
				events.on('templater:new-note-from-template', (data) => this.handleTemplater(data)),
			);
			this.registerEvent(
				vault.on('rename', (file, oldPath) => this.handleRename(file, oldPath)),
			);
			this.registerEvent(vault.on('delete', (file) => this.pending.delete(file.path)));
		});
	}

	/** 予定の取得に使う URL とトークン。どちらかが空なら null */
	calendarConfig(): { url: string; token: string } | null {
		const url = this.settings.calendarUrl.trim();
		const key = this.settings.calendarToken.trim();
		const token = key ? this.app.secretStorage.getSecret(key) : null;
		return url && token ? { url, token } : null;
	}

	/** 予定を取得し、保管庫直下のファイルを作成・更新して、件数を知らせる */
	async fetchCalendar(): Promise<void> {
		try {
			const result = await this.syncCalendar();
			if (result) new Notice(`Calendar: ${result.created} created, ${result.updated} updated.`);
		} catch (err) {
			reportError(err);
		}
	}

	/**
	 * 予定を取得し、保管庫直下のファイルを作成・更新して、件数を返す。
	 * 設定がないか、取得している最中なら null。取得に失敗したら例外を投げる
	 */
	async syncCalendar(): Promise<{ created: number; updated: number } | null> {
		const config = this.calendarConfig();
		if (!config || this.calendarBusy) return null;
		this.calendarBusy = true;
		try {
			// 範囲の終わりは、翌日の1日の区切りの時刻
			const until = moment().startOf('day').add(this.taskContext().boundary, 'minutes').format('HH:mm');
			const events = await fetchCalendarEvents(config.url, config.token, until);
			return await syncCalendarEvents(
				this.app,
				events,
				this.taskPropNames(),
				this.settings.titleHeading.trim(),
			);
		} finally {
			this.calendarBusy = false;
		}
	}

	/** 作成されたファイルを控えておく。記録は開かれたときに行う */
	private handleCreate(file: TAbstractFile): void {
		if (!(file instanceof TFile)) return;
		if (!parseExtensions(this.settings.extensions).has(file.extension.toLowerCase())) return;

		this.prunePending();
		this.pending.set(file.path, moment()); // 記録する時刻は作成時刻
	}

	/**
	 * Templater がテンプレートを書き終えたら、その時刻を作成時刻とする。
	 * 選択肢を選ぶ間に時間切れにならないように、数え始めをここからにする
	 */
	private handleTemplater(data: unknown): void {
		// 他のプラグインのイベントなので、形を確かめてから使う
		const file = typeof data === 'object' && data !== null && 'file' in data ? data.file : null;
		if (!(file instanceof TFile)) return;
		if (!parseExtensions(this.settings.extensions).has(file.extension.toLowerCase())) return;

		this.pending.set(file.path, moment());
	}

	/**
	 * 作成から一定時間内にこの端末で開かれたファイルだけを記録する。
	 * Git の pull などで入ってきたファイルは開かれないので、記録されない。
	 */
	private handleOpen(file: TFile | null): void {
		if (!file) return;
		const createdAt = this.pending.get(file.path);
		if (!createdAt) return;
		this.pending.delete(file.path);
		if (moment().diff(createdAt) > OPEN_WINDOW_MS) return;

		void this.logEntry(file, createdAt, ` ${this.taskLabels().create}`);
	}

	/**
	 * デイリーノートを新しく開いたら、カーソルを末尾に置く。
	 * タブを切り替えただけのときや、見出しへのリンク・「戻る」などで位置が決まっているときは動かさない
	 */
	private moveCursorToEnd(file: TFile | null): void {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!file || !view || view.file !== file) return;
		const shown = this.shownFiles.get(view.leaf);
		this.shownFiles.set(view.leaf, file.path);
		if (shown === file.path) return;
		if (!this.settings.cursorToEnd || view.getMode() !== 'source') return;

		const dn = getDailyNotes(this.app);
		if (!dn || !isDailyNote(file, dn)) return;
		const { editor } = view;
		const cursor = editor.getCursor();
		if (cursor.line !== 0 || cursor.ch !== 0) return; // 先頭でなければ、位置が決まっている

		// 末尾の空行の上が空の箇条書きなら、その行末に置く
		let line = editor.lastLine();
		let item = line;
		while (item > 0 && isBlank(editor.getLine(item))) item--;
		if (isEmptyItem(editor.getLine(item))) line = item;
		const pos = { line, ch: editor.getLine(line).length };
		editor.setCursor(pos);
		editor.scrollIntoView({ from: pos, to: pos }, true);
	}

	/** 開かれる前に改名されたら、控えのパスも変える */
	private handleRename(file: TAbstractFile, oldPath: string): void {
		const createdAt = this.pending.get(oldPath);
		if (!createdAt) return;
		this.pending.delete(oldPath);
		this.pending.set(file.path, createdAt);
	}

	/** 時間切れの控えを消す（pull で大量に作られた場合に溜まらないように） */
	private prunePending(): void {
		const now = moment();
		for (const [path, at] of this.pending) {
			if (now.diff(at) > OPEN_WINDOW_MS) this.pending.delete(path);
		}
	}

	/**
	 * デイリーノートの、時刻に合う場所に1行記録する（キューで順番に処理）。
	 * 行頭には time（既定は at の時刻）を書く。置き場所は at で決める。
	 * その下に children を入れる（なければ、設定がオンなら空のバレット）。
	 * 追記した場所を返す。記録しなかったとき、失敗したときは null
	 */
	private logEntry(
		file: TFile,
		at: Moment,
		suffix = '',
		children: string[] = [],
		time = at.format('HH:mm'),
	): Promise<LoggedLine | null> {
		const below = children.length > 0 ? children : this.settings.childBullet ? ['\t- '] : [];
		return this.logLine(
			at,
			(dn) =>
				// デイリーノート自身と、処理を待つ間に削除されたファイルは対象外
				!isDailyNote(file, dn) && this.app.vault.getFileByPath(file.path) !== null,
			(dailyNote) => {
				const link = this.app.fileManager.generateMarkdownLink(file, dailyNote.path);
				return `- ${time} ${link}${suffix}`;
			},
			below,
		);
	}

	/**
	 * デイリーノートの、at に合う場所に1行と、その下に below の行を記録する（キューで順番に処理）。
	 * accept が false を返したら記録しない。追記した場所を返す。記録しなかったとき、失敗したときは null
	 */
	private logLine(
		at: Moment,
		accept: (dn: DailyNotesInstance) => boolean,
		text: (dailyNote: TFile) => string,
		below: string[],
	): Promise<LoggedLine | null> {
		return this.enqueue(async () => {
			const dn = getDailyNotes(this.app);
			if (!dn) {
				if (!this.warnedNoDailyNotes) new Notice(NO_DAILY_NOTES_MESSAGE);
				this.warnedNoDailyNotes = true;
				return null;
			}
			this.warnedNoDailyNotes = false; // 使えるようになったら、次に使えなくなったときにまた知らせる
			if (!accept(dn)) return null;

			const { useHeadings, logToPreviousDay, timeSlots } = this.settings;
			const slots = useHeadings ? parseTimeSlots(timeSlots).slots : [];
			const { date, slot } = resolvePlacement(at, slots, logToPreviousDay);

			return updateDailyNote(this.app, dn, date, (data, dailyNote) => {
				// 子の行は2行目から一緒に入れる（返す行番号は記録の行のまま）
				const line = [text(dailyNote), ...below].join('\n');
				return slot
					? insertUnderHeading(data, slot, slots, line)
					: appendLine(data, line);
			});
		});
	}

	/** 処理をキューに入れ、その結果を返す。失敗したら知らせて null を返し、キューは止めない */
	private enqueue<T>(task: () => Promise<T>): Promise<T | null> {
		const result = this.queue.then(task);
		this.queue = result.then(() => undefined, reportError);
		return result.catch(() => null); // 知らせるのは上の1回だけ
	}

	/** タスクを開始する。開始日時を書き込み、デイリーノートに記録する */
	async startTask(file: TFile): Promise<void> {
		await this.beginTask(file, false);
	}

	/** 開始を押し忘れたタスクを、開始時刻不明のまま実行中にする（開始日時は日付だけ、記録は ??:??） */
	async forgotStartTask(file: TFile): Promise<void> {
		await this.beginTask(file, true);
	}

	/**
	 * 開始と開始忘れの共通処理。記録した行と、場所のプロパティのリンクと、ノートを開くかを返す。
	 * ui が false なら、記録した行もリンクのモーダルも出さず、ノートも開かない（CLI から実行するとき）
	 */
	async beginTask(
		file: TFile,
		unknownStart: boolean,
		ui = true,
	): Promise<{ logged: LoggedLine | null; links: FoundLink[]; open: boolean }> {
		if (!this.ensureDailyNotes()) return { logged: null, links: [], open: false };

		const now = moment();
		const names = this.taskPropNames();
		const updated = this.waitForMetadata(file); // 書き換えより前に待ち始める
		const before: { location: unknown; open: boolean } = { location: null, open: false };

		// フロントマターがなければ、processFrontMatter が作る
		await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
			before.location = fm[names.location];
			before.open = fm[names.open] === true;
			fm[names.start] = now.format(unknownStart ? PROP_DAY_FORMAT : PROP_DATE_FORMAT);
			// 前回の終了日時は値だけ空にする（同じ分に終了・開始しても実行中と判定できるように）
			if (names.end in fm) fm[names.end] = null;
			// 実行したので、スキップを取り消す（値だけ空にする）
			if (names.skip in fm) fm[names.skip] = null;
		});
		const steps = await this.readSteps(file);
		const time = unknownStart ? UNKNOWN_TIME : now.format('HH:mm');
		const logged = await this.logEntry(file, now, ` ${this.taskLabels().start}`, steps, time);
		await updated;
		// 場所のプロパティに URL か内部リンクがあれば、すぐ開けるように出す
		const links = this.settings.showLinksOnStart ? findLinks(before.location) : [];
		const open = before.open;
		if (!ui) return { logged, links, open };

		// タスクのノートを先に開き、デイリーノートの記録の行を後から前に出す
		if (open) await this.openTaskNote(file);
		await this.showLoggedLine(logged, steps.length > 0 || this.settings.childBullet);
		if (links.length > 0) new LinkModal(this.app, file.basename, links, file).open();
		return { logged, links, open };
	}

	/**
	 * 記録の下にコピーする行（1段インデント済み）。ステップの見出しの下にある未チェックのチェックボックス
	 * （どの深さでも、今日の曜日だけを書いたバレットの下にあるものも）。
	 * なければ、表示名の見出しの節から、表示名と同じ項目（ほかの項目の下にあってもよい）を子の行ごと使う。
	 * その行のチェックボックスは普通のバレットにする（デイリーノートでチェックしても、ノートは変わらないため）
	 */
	private async readSteps(file: TFile): Promise<string[]> {
		const steps = this.settings.stepsHeading.trim();
		const title = this.settings.titleHeading.trim();
		if (steps === '' && title === '') return [];
		const data = await this.app.vault.read(file);
		// フロントマターの「# コメント」を見出しと取り違えないよう、本文だけを見る
		const body = data.slice(getFrontMatterInfo(data).contentStart);
		// 曜日だけを書いたバレットは、今日（論理上）の曜日なら子の行を使い、違う曜日なら外す
		const days = this.weekdays();
		const lines = steps !== '' ? openSteps(body, steps, days) : [];
		if (lines.length > 0 || title === '') return lines;
		// 表示名の見出しからは、表示名と同じ項目だけ（子の行を含む）
		const [first, ...rest] = firstOpenBlock(body, title, days);
		return first === undefined ? [] : [first.replace(/^([ \t]*[-*+] )\[ \] /, '$1'), ...rest];
	}

	/** タスクを終了する。予定日時は値だけ空にする */
	async endTask(file: TFile): Promise<void> {
		await this.finishTask(file, 'end');
	}

	/** タスクを中断する。再開の見込み時刻を予定日時に入れて、一覧に残す */
	async interruptTask(file: TFile): Promise<void> {
		await this.finishTask(file, 'interrupt');
	}

	/** 終了を押し忘れたタスクを終了する（時刻と所要時間は ??:??） */
	async forgotEndTask(file: TFile): Promise<void> {
		await this.finishTask(file, 'forgotEnd');
	}

	/** 開始も終了も押し忘れたタスクを、実行済みとして記録する（時刻と所要時間は ??:??） */
	async doneTask(file: TFile): Promise<void> {
		await this.finishTask(file, 'done');
	}

	/**
	 * 終了・中断・終了忘れ・実行済みの共通処理。終了日時を書き込み、所要時間付きで記録する。
	 * 終了忘れと実行済みでも、実行中でなくすために終了日時は今にする（記録は ??:??）。
	 * show が false なら、記録した行を表示しない（就寝でまとめて処理するとき、CLI から実行するとき）。
	 * 記録した行を返す
	 */
	async finishTask(
		file: TFile,
		mode: 'end' | 'interrupt' | 'forgotEnd' | 'done',
		show = true,
	): Promise<LoggedLine | null> {
		if (!this.ensureDailyNotes()) return null;

		const now = moment();
		const names = this.taskPropNames();
		const before: { start: Moment | null; startKnown: boolean } = {
			start: null,
			startKnown: false,
		};
		const updated = this.waitForMetadata(file);

		await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
			const props = readTask(fm, names);
			before.start = props?.start ?? null;
			before.startKnown = props?.startKnown ?? false;
			fm[names.end] = now.format(PROP_DATE_FORMAT);

			// 実行済みなら、スキップを取り消す（値だけ空にする）
			if (mode === 'done' && names.skip in fm) fm[names.skip] = null;
			if (mode !== 'interrupt') {
				if (names.scheduled in fm) fm[names.scheduled] = null; // 値だけ空にする
			} else {
				// 一定時間後に再開する見込みとして、予定日時を入れる（日付をまたいでもよい）
				const resumeAt = now.clone().add(this.resumeMinutes(), 'minutes');
				fm[names.scheduled] = resumeAt.format(PROP_DATE_FORMAT);
			}
		});

		const labels = this.taskLabels();
		const label = {
			end: labels.end,
			interrupt: labels.interrupt,
			forgotEnd: labels.end,
			done: labels.done,
		}[mode];
		const forgot = mode === 'forgotEnd' || mode === 'done';
		// 開始時刻が分からなければ（開始忘れ）、所要時間も分からない
		let duration = '';
		if (forgot || (before.start && !before.startKnown)) duration = ` (${UNKNOWN_TIME})`;
		else if (before.start) duration = ` (${formatDuration(before.start, now)})`;
		const time = forgot ? UNKNOWN_TIME : now.format('HH:mm');
		const logged = await this.logEntry(file, now, ` ${label}${duration}`, [], time);
		await updated;
		if (show) await this.showLoggedLine(logged, this.settings.childBullet);
		return logged;
	}

	/**
	 * タスクをスキップする。スキップ日時を書き込み、予定日時の値を空にし、設定がオンならデイリーノートに記録する。
	 * 周期がなければ、もう一覧に出ないことを知らせる。
	 * show が false なら、記録した行も知らせるモーダルも出さない（就寝でまとめて処理するとき、CLI から実行するとき）。
	 * 記録した行（記録しない設定なら null）と、周期があるかを返す
	 */
	async skipTask(
		file: TFile,
		show = true,
	): Promise<{ logged: LoggedLine | null; repeats: boolean }> {
		const log = this.settings.logSkip;
		if (log && !this.ensureDailyNotes()) return { logged: null, repeats: false };

		const now = moment();
		const names = this.taskPropNames();
		const updated = this.waitForMetadata(file);
		let repeats = false;

		await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
			repeats = (readTask(fm, names)?.cycle.length ?? 0) > 0;
			fm[names.skip] = now.format(PROP_DATE_FORMAT);
			if (names.scheduled in fm) fm[names.scheduled] = null; // 予定を取り消す。値だけ空にする（終了と同じ）
		});

		// 理由を書けるよう、記録の下のバレットにカーソルを置く
		const logged = log ? await this.logEntry(file, now, ` ${this.taskLabels().skip}`) : null;
		await updated;
		if (!show) return { logged, repeats };

		await this.showLoggedLine(logged, this.settings.childBullet);
		if (!repeats) new SkipWarningModal(this.app, file).open();
		return { logged, repeats };
	}

	/**
	 * 予定日時を入れ直す（null なら値だけ空にする）。記録はしない。
	 * 論理上の今日の予定なら、スキップを取り消す（今日スキップしたままだと、一覧に出ないため）
	 */
	async scheduleTask(file: TFile, at: TaskDate | null): Promise<void> {
		const names = this.taskPropNames();
		const ctx = this.taskContext();
		const updated = this.waitForMetadata(file);
		await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
			fm[names.scheduled] = at
				? at.value.format(at.hasTime ? PROP_DATE_FORMAT : PROP_DAY_FORMAT)
				: null;
			const today = at !== null && scheduledDay(at, ctx).isSame(ctx.today, 'day');
			if (today && names.skip in fm) fm[names.skip] = null; // 値だけ空にする
		});
		await updated;
	}

	/** 割り込みタスクの名前を入力するモーダルを出し、確定したら記録する。done は記録の後に呼ぶ */
	openInterruptionModal(done?: () => void): void {
		new InterruptionModal(this.app, (name, kind) => {
			void this.logInterruption(name, kind)
				.catch(reportError)
				.finally(() => done?.());
		}).open();
	}

	/**
	 * 割り込みタスクを記録する。開始と開始済みなら、実行中のタスクを開始の古い順にすべて中断してから記録する。
	 * 今の時間帯に「- HH:mm 名前 言葉」（リンクなし）を記録する。開始済みは「??:?? 名前 開始の言葉」、
	 * 終了済みは「??:?? 名前 実行済みの言葉 (??:??)」（タスクの押し忘れの記録と同じ形）。
	 * 追跡しないので、終了に所要時間は付けない。途中の中断ではデイリーノートを表示しない。
	 * ui が false なら、最後に記録した行も表示しない（CLI から実行するとき）。記録した行を返す
	 */
	async logInterruption(name: string, kind: InterruptionKind = 'start', ui = true): Promise<LoggedLine | null> {
		if (!this.ensureDailyNotes()) return null;

		if (kind === 'start' || kind === 'forgotStart') {
			for (const file of this.runningTasks()) await this.finishTask(file, 'interrupt', false);
		}

		const now = moment();
		const labels = this.taskLabels();
		const label = {
			start: labels.start,
			end: labels.end,
			forgotStart: labels.start,
			done: `${labels.done} (${UNKNOWN_TIME})`,
		}[kind];
		const time = kind === 'forgotStart' || kind === 'done' ? UNKNOWN_TIME : now.format('HH:mm');
		const text = `- ${time} ${name} ${label}`;
		const below = this.settings.childBullet ? ['\t- '] : [];
		const logged = await this.logLine(now, () => true, () => text, below);
		if (ui) await this.showLoggedLine(logged, this.settings.childBullet);
		return logged;
	}

	/** 実行中のタスクを、開始日時の古い順に（デイリーノートと休日のノートは除く） */
	private runningTasks(): TFile[] {
		const dn = getDailyNotes(this.app);
		const holidayNote = this.holidayNote();
		const names = this.taskPropNames();
		const running: { file: TFile; start: number }[] = [];
		for (const file of this.app.vault.getMarkdownFiles()) {
			if ((dn && isDailyNote(file, dn)) || file === holidayNote) continue;
			const props = readTask(this.app.metadataCache.getFileCache(file)?.frontmatter, names);
			if (props?.start && isRunning(props)) running.push({ file, start: props.start.valueOf() });
		}
		return running.sort((a, b) => a.start - b.start).map((r) => r.file);
	}

	/**
	 * 就寝する。files を順に（実行中なら終了してから）スキップし、最後に就寝を記録する。
	 * 就寝の行はリンクなしで、下にバレットを入れない。
	 * 記録したら、デイリーノートを1つ残して、中央と別ウィンドウのタブをすべて閉じる。
	 * ui が false なら、タブを閉じず、就寝の行も表示しない（CLI から実行するとき）。就寝の行を返す
	 */
	async goToBed(files: TFile[], ui = true): Promise<LoggedLine | null> {
		if (!this.ensureDailyNotes()) return null;

		const names = this.taskPropNames();
		// 記録の順を一覧の順にそろえるため、1件ずつ待つ
		for (const file of files) {
			const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
			const props = readTask(fm, names);
			if (props && isRunning(props)) await this.finishTask(file, 'end', false);
			await this.skipTask(file, false);
		}

		const now = moment();
		const labels = this.taskLabels();
		const text = `- ${now.format('HH:mm')} ${labels.sleep} ${labels.start}`;
		const logged = await this.logLine(now, () => true, () => text, []);
		if (!ui) return logged;
		if (logged) this.closeTabsExcept(logged.file);
		await this.showLoggedLine(logged, false);
		return logged;
	}

	/** 中央と別ウィンドウのタブを、file を表示しているタブ1つ（行き先のタイルのもの）を残して、すべて閉じる */
	private closeTabsExcept(file: TFile): void {
		const keep = this.leafShowing(file);
		const leaves: WorkspaceLeaf[] = [];
		this.app.workspace.iterateRootLeaves((leaf) => {
			if (leaf !== keep) leaves.push(leaf);
		});
		for (const leaf of leaves) leaf.detach();
	}

	/**
	 * 設定がオンなら、デイリーノートを前に出し（開いていなければ新しいタブで開く）、
	 * 追記した行の下の行（below が false なら追記した行）の末尾にカーソルを置く
	 */
	private async showLoggedLine(logged: LoggedLine | null, below: boolean): Promise<void> {
		if (!logged || !this.settings.openDailyNote) return;
		const { workspace } = this.app;

		let leaf = this.leafShowing(logged.file);
		if (!leaf) {
			leaf = workspace.getLeaf('tab');
			await leaf.openFile(logged.file);
			// 右のタイルへ振り分けられたら、開いたのは別のタブ
			leaf = this.leafShowing(logged.file) ?? leaf;
		}
		workspace.setActiveLeaf(leaf, { focus: true });
		await workspace.revealLeaf(leaf);

		// 閲覧モードではカーソルは見えないが、タブを前に出すところまでは行う
		if (!(leaf.view instanceof MarkdownView)) return;
		const editor = leaf.view.editor;
		if (!(await this.waitForLine(editor, logged))) return;
		// 下に入れたバレットやステップがあれば、その最初の行に置く
		const next = logged.line + 1;
		const pos =
			below && next < editor.lineCount()
				? { line: next, ch: editor.getLine(next).length }
				: { line: logged.line, ch: logged.text.length };
		editor.setCursor(pos);
		editor.scrollIntoView({ from: pos, to: pos }, true);
		editor.focus();
	}

	/** そのファイルを表示しているタブ（振り分けるなら、行き先のタイルにあるものだけ）。なければ undefined */
	private leafShowing(file: TFile): WorkspaceLeaf | undefined {
		const side = this.sideOf(file);
		return this.app.workspace
			.getLeavesOfType('markdown')
			.find(
				(l) =>
					l.view instanceof MarkdownView &&
					l.view.file?.path === file.path &&
					isOnSide(this.app, l, side),
			);
	}

	/** ファイルを開くタイル。デイリーノートは右、それ以外は左。設定がオフなら null */
	private sideOf(file: TFile): Side {
		if (!this.settings.splitDailyNotes) return null;
		const dn = getDailyNotes(this.app);
		return dn && isDailyNote(file, dn) ? 'right' : 'left';
	}

	/** タスクのノートを、開いているタブがあればそのタイルで前に出し、なければ新しいタブで開く */
	private async openTaskNote(file: TFile): Promise<void> {
		const { workspace } = this.app;
		let leaf = this.leafShowing(file);
		if (!leaf) {
			leaf = workspace.getLeaf('tab');
			await leaf.openFile(file);
			leaf = this.leafShowing(file) ?? leaf;
		}
		await workspace.revealLeaf(leaf);
	}

	/** そのファイルを開いているタブがあれば前に出し、なければ今のタブで開く */
	private async revealFile(file: TFile): Promise<void> {
		const { workspace } = this.app;
		let leaf = this.leafShowing(file);
		if (!leaf) {
			leaf = workspace.getLeaf(false);
			await leaf.openFile(file);
			leaf = this.leafShowing(file) ?? leaf;
		}
		workspace.setActiveLeaf(leaf, { focus: true });
		await workspace.revealLeaf(leaf);
	}

	/**
	 * 前後のデイリーノートを探す基準の日付。中央でいちばん最近のタブがデイリーノートならその日付、
	 * そうでなければ論理上の今日（サイドバーのボタンを押した時点では、アクティブなのはタスク一覧なので）
	 */
	dailyNoteBase(): Moment {
		const dn = getDailyNotes(this.app);
		const view = this.app.workspace.getMostRecentLeaf()?.view;
		const file = view instanceof FileView ? view.file : null;
		return (dn && file && dailyNoteDate(file, dn)) || this.taskContext().today;
	}

	/** 前（dir = -1）か後（dir = 1）の、既存のデイリーノート。なければ null */
	adjacentDailyNote(dir: -1 | 1): TFile | null {
		const dn = getDailyNotes(this.app);
		return dn ? adjacentDailyNote(this.app, dn, this.dailyNoteBase(), dir) : null;
	}

	/** 論理上の今日のデイリーノートを開く（なければテンプレート付きで作る） */
	async openToday(): Promise<void> {
		const dn = getDailyNotes(this.app);
		if (!dn) {
			new Notice(NO_DAILY_NOTES_MESSAGE);
			return;
		}
		await this.revealFile(await getOrCreateDailyNote(dn, this.taskContext().today));
	}

	/** 前か後の、既存のデイリーノートを開く */
	async openAdjacent(dir: -1 | 1): Promise<void> {
		const file = this.adjacentDailyNote(dir);
		if (file) await this.revealFile(file);
	}

	/**
	 * エディターに追記した行が入るまで待つ（一定時間で打ち切り、false を返す）。
	 * 開いたままのデイリーノートを書き換えると、エディターへの反映が少し遅れるため
	 */
	private async waitForLine(editor: Editor, logged: LoggedLine, timeout = 1000): Promise<boolean> {
		const start = Date.now();
		while (editor.lineCount() <= logged.line || editor.getLine(logged.line) !== logged.text) {
			if (Date.now() - start > timeout) return false;
			await sleep(50);
		}
		return true;
	}

	/**
	 * 開いているファイルが条件に合うときだけコマンドを実行する（checkCallback 用）。
	 * Markdown で、デイリーノートでなく、実行中かどうかが needRunning と一致するとき。
	 * プロパティがないファイルは「実行中でない」とみなすので、開始できる。
	 */
	private taskCommand(
		checking: boolean,
		needRunning: boolean,
		run: (file: TFile) => Promise<unknown>,
	): boolean {
		const file = this.app.workspace.getActiveFile();
		const state = file ? this.taskState(file) : null;
		if (!file || state === null || (state === 'running') !== needRunning) return false;

		if (!checking) {
			void run(file).catch(reportError);
		}
		return true;
	}

	/** Daily notes が使えるか確かめ、使えなければ知らせる（ボタンやコマンドから操作したとき用） */
	private ensureDailyNotes(): boolean {
		if (getDailyNotes(this.app)) return true;
		new Notice(NO_DAILY_NOTES_MESSAGE);
		return false;
	}

	/** そのファイルの metadataCache が更新されるのを待つ（一定時間で打ち切る） */
	private waitForMetadata(file: TFile, timeout = 2000): Promise<void> {
		return new Promise((resolve) => {
			const cache = this.app.metadataCache;
			const finish = () => {
				cache.offref(ref);
				window.clearTimeout(timer);
				resolve();
			};
			const ref = cache.on('changed', (changed) => {
				if (changed.path === file.path) finish();
			});
			const timer = window.setTimeout(finish, timeout);
		});
	}

	/**
	 * タスクとして操作できるか。Markdown でデイリーノートでなければ、実行中なら 'running'、そうでなければ 'idle'。
	 * それ以外は null。デイリーノートが無効でもタスクとして扱い、実行時に startTask などが知らせる
	 */
	taskState(file: TFile): 'running' | 'idle' | null {
		if (file.extension !== 'md') return null;
		const dn = getDailyNotes(this.app);
		if (dn && isDailyNote(file, dn)) return null;
		const props = readTask(this.app.metadataCache.getFileCache(file)?.frontmatter, this.taskPropNames());
		return props !== null && isRunning(props) ? 'running' : 'idle';
	}

	/** 今日表示するタスクと、今日スキップしたタスクを集める。nameOf は表示名 */
	collectTasks(ctx: TaskContext, nameOf: (file: TFile) => string): TaskEntry[] {
		const names = this.taskPropNames();
		const dn = getDailyNotes(this.app);
		const holidayNote = this.holidayNote();
		const entries: TaskEntry[] = [];

		for (const file of this.app.vault.getMarkdownFiles()) {
			if (dn && isDailyNote(file, dn)) continue;
			if (file === holidayNote) continue; // 休日の判定に使うノートはタスクではない
			const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
			const props = readTask(fm, names);
			if (!props || !(isVisible(props, ctx) || isSkippedToday(props, ctx))) continue;
			entries.push({
				file,
				name: nameOf(file),
				props,
				scheduled: effectiveScheduled(props, ctx),
				group: groupOf(props, ctx),
			});
		}
		return entries;
	}

	/** 今日のタスクを、表示名を読んでから、タスク一覧と同じ並びにする（並び順は表示名も使うため） */
	async orderedTasks(ctx: TaskContext): Promise<TaskEntry[]> {
		const files = this.collectTasks(ctx, (f) => f.basename).map((e) => e.file);
		const titles = new Map<string, string>();
		const days = this.weekdays(ctx);
		for (const file of files) {
			const title = await this.readTitle(file, undefined, days);
			if (title) titles.set(file.path, title);
		}
		return orderTasks(this.collectTasks(ctx, (f) => titles.get(f.path) ?? f.basename));
	}

	/** 就寝でスキップするタスク。タスク一覧の就寝ボタンと同じく、スキップ済みを除いた一覧の順 */
	async bedtimeTasks(ctx: TaskContext): Promise<TaskEntry[]> {
		return (await this.orderedTasks(ctx)).filter((e) => e.group !== GROUP_SKIPPED);
	}

	/** 確認のモーダルを出してから就寝する（コマンド用） */
	async confirmBedtime(): Promise<void> {
		const entries = await this.bedtimeTasks(this.taskContext());
		const running = entries.filter((e) => isRunning(e.props)).length;
		new SleepConfirmModal(this.app, entries.length, running, () => {
			void this.goToBed(entries.map((e) => e.file)).catch(reportError);
		}).open();
	}

	/**
	 * タスクのノートの表示名。見出し（既定は設定の Title heading）の下の、一番上の未チェックのチェックボックスの文字列
	 * （曜日だけを書いたバレットは、今日の曜日のものだけを見る）。
	 * なければ null
	 */
	async readTitle(
		file: TFile,
		heading = this.settings.titleHeading.trim(),
		days = this.weekdays(),
	): Promise<string | null> {
		if (heading === '') return null;
		const data = await this.app.vault.cachedRead(file);
		// フロントマターの「# コメント」を見出しと取り違えないよう、本文だけを見る
		return firstOpenItem(data.slice(getFrontMatterInfo(data).contentStart), heading, days);
	}

	/**
	 * 曜日だけを書いたバレットの判定に使う値。周期と同じく、毎日・平日・休日も使える
	 * （平日・休日は休日のノートで決める）
	 */
	weekdays(ctx = this.taskContext()): Weekdays {
		return {
			all: [...ctx.weekdays, ctx.everyday, ctx.workday, ctx.holiday],
			today: [
				ctx.weekdays[ctx.today.isoWeekday() - 1] ?? '',
				ctx.everyday,
				ctx.isHoliday ? ctx.holiday : ctx.workday,
			],
		};
	}

	/** 右サイドバーにタスク一覧を開く（すでにあれば表示する） */
	async activateTaskView(): Promise<void> {
		const { workspace } = this.app;
		let leaf = workspace.getLeavesOfType(VIEW_TYPE_TASKS)[0];
		if (!leaf) {
			const right = workspace.getRightLeaf(false);
			if (!right) return;
			await right.setViewState({ type: VIEW_TYPE_TASKS, active: true });
			leaf = right;
		}
		await workspace.revealLeaf(leaf);
	}

	/** タスクの判定に使う情報（論理上の今日など） */
	taskContext(): TaskContext {
		const s = this.settings;
		const slots = s.useHeadings ? parseTimeSlots(s.timeSlots).slots : [];
		const boundary = dayBoundary(slots, s.logToPreviousDay);
		const today = logicalDate(moment(), boundary);
		const holidayNote = this.holidayNote();
		const holidayFm = holidayNote
			? this.app.metadataCache.getFileCache(holidayNote)?.frontmatter
			: undefined;
		return {
			today,
			boundary,
			slots,
			toPreviousDay: s.logToPreviousDay,
			dayEnd: parseTime(s.dayEnd),
			everyday: s.everydayValue.trim() || DEFAULT_SETTINGS.everydayValue,
			weekdays:
				parseWeekdays(s.weekdayValues) ?? parseWeekdays(DEFAULT_SETTINGS.weekdayValues) ?? [],
			workday: s.workdayValue.trim() || DEFAULT_SETTINGS.workdayValue,
			holiday: s.holidayValue.trim() || DEFAULT_SETTINGS.holidayValue,
			isHoliday: isHolidayToday(holidayFm, this.taskPropNames().scheduled, today, boundary),
		};
	}

	/** 休日の判定に使うノート（リンクと同じ探し方）。設定が空か、見つからなければ null */
	holidayNote(): TFile | null {
		const name = this.settings.holidayNote.trim();
		return name ? this.app.metadataCache.getFirstLinkpathDest(name, '') : null;
	}

	/** タスクのプロパティ名（空欄なら既定値） */
	taskPropNames(): TaskPropNames {
		const s = this.settings;
		const d = DEFAULT_SETTINGS;
		const pick = (v: string, fallback: string) => v.trim() || fallback;
		return {
			cycle: pick(s.cycleProp, d.cycleProp),
			section: pick(s.sectionProp, d.sectionProp),
			scheduled: pick(s.scheduledProp, d.scheduledProp),
			start: pick(s.startProp, d.startProp),
			end: pick(s.endProp, d.endProp),
			time: pick(s.timeProp, d.timeProp),
			skip: pick(s.skipProp, d.skipProp),
			estimate: pick(s.estimateProp, d.estimateProp),
			tag: pick(s.tagProp, d.tagProp),
			location: pick(s.locationProp, d.locationProp),
			open: pick(s.openProp, d.openProp),
		};
	}

	/** 記録、ボタン、グループ名に使う文字（空欄なら既定値） */
	taskLabels(): {
		create: string;
		start: string;
		end: string;
		interrupt: string;
		skip: string;
		done: string;
		sleep: string;
		running: string;
		other: string;
		skipped: string;
	} {
		const s = this.settings;
		const d = DEFAULT_SETTINGS;
		const pick = (v: string, fallback: string) => v.trim() || fallback;
		return {
			create: pick(s.createLabel, d.createLabel),
			start: pick(s.startLabel, d.startLabel),
			end: pick(s.endLabel, d.endLabel),
			interrupt: pick(s.interruptLabel, d.interruptLabel),
			skip: pick(s.skipLabel, d.skipLabel),
			done: pick(s.doneLabel, d.doneLabel),
			sleep: pick(s.sleepLabel, d.sleepLabel),
			running: pick(s.runningGroupLabel, d.runningGroupLabel),
			other: pick(s.otherGroupLabel, d.otherGroupLabel),
			skipped: pick(s.skippedGroupLabel, d.skippedGroupLabel),
		};
	}

	/** 中断から再開までの見込み（分）。不正な値なら既定値 */
	resumeMinutes(): number {
		return this.minutesSetting(this.settings.resumeMinutes, DEFAULT_SETTINGS.resumeMinutes);
	}

	/** 分の設定を数にする。不正な値なら既定値 */
	private minutesSetting(value: string, fallback: string): number {
		const v = value.trim();
		return /^\d+$/.test(v) ? Number(v) : Number(fallback);
	}

	async loadSettings() {
		const data = ((await this.loadData()) ?? {}) as Partial<DailyLoggingSettings> & {
			actionsHeading?: unknown;
		};
		// 0.5.0 の「Actions heading」の値を引き継ぐ
		if (typeof data.actionsHeading === 'string' && data.stepsHeading === undefined) {
			data.stepsHeading = data.actionsHeading;
		}
		// 使われなくなった設定のキーは捨てる（data.json に残り続けないように）
		const unknown = Object.keys(data).filter((key) => !(key in DEFAULT_SETTINGS));
		for (const key of unknown) delete (data as Record<string, unknown>)[key];
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
		if (unknown.length > 0) await this.saveSettings();
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
}
