import type { moment } from 'obsidian';

type Moment = ReturnType<typeof moment>;

export interface TimeSlot {
	minutes: number; // 0:00 からの経過分
	heading: string;
	tag: string;
}

export interface Placement {
	date: Moment; // 追記先デイリーノートの日付
	slot: TimeSlot | null; // 追記先の見出し（見出しなしなら null）
}

export interface Inserted {
	data: string; // 追記後の内容
	line: number; // 追記した行の番号（0から）
}

export const isBlank = (s: string | undefined): boolean => (s ?? '').trim() === '';

/** 中身のない箇条書き（「- 」など、記号とスペースだけ） */
export const isEmptyItem = (s: string | undefined): boolean => /^[ \t]*[-*+][ \t]*$/.test(s ?? '');

/** 追記する位置の上で詰める行（空行と空の箇条書き） */
const isSpace = (s: string | undefined): boolean => isBlank(s) || isEmptyItem(s);

/** 「H:mm」「HH:mm」を 0:00 からの分にする。不正なら null */
export function parseTime(value: string): number | null {
	const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
	const h = Number(m?.[1]);
	const min = Number(m?.[2]);
	return m && h <= 23 && min <= 59 ? h * 60 + min : null;
}

/** 「時刻 | 見出し | タグ」を1行ずつ読み、時刻順に並べて返す */
export function parseTimeSlots(value: string): { slots: TimeSlot[]; errors: string[] } {
	const slots: TimeSlot[] = [];
	const errors: string[] = [];

	value.split('\n').forEach((raw, i) => {
		if (isBlank(raw)) return;
		const [time = '', heading = '', tag = ''] = raw.split('|').map((s) => s.trim());
		const m = /^(\d{1,2}):(\d{2})$/.exec(time);
		const h = Number(m?.[1]);
		const min = Number(m?.[2]);
		if (!m || h > 23 || min > 59) {
			errors.push(`Line ${i + 1}: invalid time "${time}".`);
			return;
		}
		if (heading === '') {
			errors.push(`Line ${i + 1}: heading is empty.`);
			return;
		}
		slots.push({ minutes: h * 60 + min, heading, tag });
	});

	slots.sort((a, b) => a.minutes - b.minutes);
	return { slots, errors };
}

/** 時刻から、追記先の日付と見出しを決める */
export function resolvePlacement(at: Moment, slots: TimeSlot[], toPreviousDay: boolean): Placement {
	const first = slots[0];
	const last = slots[slots.length - 1];
	if (!first || !last) return { date: at.clone(), slot: null };

	const minutes = at.hours() * 60 + at.minutes();
	if (minutes < first.minutes) {
		return toPreviousDay
			? { date: at.clone().subtract(1, 'day'), slot: last }
			: { date: at.clone(), slot: null };
	}

	let current = first;
	for (const s of slots) {
		if (s.minutes <= minutes) current = s;
	}
	return { date: at.clone(), slot: current };
}

/** 1日の境界（0:00 からの分）。これより前の時刻は前日として扱う */
export function dayBoundary(slots: TimeSlot[], toPreviousDay: boolean): number {
	return toPreviousDay ? (slots[0]?.minutes ?? 0) : 0;
}

/** 境界を考慮した論理上の日付（その日の 0:00）を返す */
export function logicalDate(at: Moment, boundary: number): Moment {
	return at.clone().subtract(boundary, 'minutes').startOf('day');
}

interface HeadingLine {
	index: number;
	level: number;
	text: string;
}

/** コードブロックの区切りの行。リストの記号や引用の > の後ろにあってもよい */
const FENCE = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+|>[ \t]?)*(`{3,}|~{3,})(.*)$/;

/** 見出し行を探す（コードブロックの中は除く） */
function findHeadings(lines: string[]): HeadingLine[] {
	const result: HeadingLine[] = [];
	let fence: string | null = null; // 開いているコードブロックの区切り

	lines.forEach((line, index) => {
		const f = FENCE.exec(line);
		const mark = f?.[1] ?? '';
		const rest = f?.[2] ?? '';
		if (fence === null) {
			// ``` の後ろの文字（言語名など）に ` は入らない
			if (f && !(mark.startsWith('`') && rest.includes('`'))) {
				fence = mark;
				return;
			}
		} else {
			// 閉じるのは、同じ記号で同じ長さ以上、後ろに文字がない行だけ
			if (f && mark[0] === fence[0] && mark.length >= fence.length && rest.trim() === '') {
				fence = null;
			}
			return;
		}
		const m = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
		if (m) result.push({ index, level: (m[1] ?? '').length, text: m[2] ?? '' });
	});
	return result;
}

/** 見出し（レベルは問わない）の節の行。次の同レベル以上の見出しまで。見出しがなければ空 */
function sectionLines(data: string, heading: string): string[] {
	const lines = data.split('\n');
	const headings = findHeadings(lines);
	const target = headings.find((h) => h.text === heading);
	if (!target) return [];
	const next = headings.find((h) => h.index > target.index && h.level <= target.level);
	return lines.slice(target.index + 1, next ? next.index : lines.length);
}

const OPEN_CHECKBOX = /^[ \t]*[-*+] \[ \]/;

/**
 * 曜日の項目の判定に使う値。all は書ける値（7つの曜日と、毎日・平日・休日）、
 * today は論理上の今日に当たる値（今日の曜日、毎日、平日か休日）
 */
export interface Weekdays {
	all: string[];
	today: string[];
}

/** 中で使う曜日（小文字にしたもの） */
type StepDays = Weekdays;

const NO_DAYS: Weekdays = { all: [], today: [] };

function normalizeDays(days: Weekdays): StepDays {
	const lower = (values: string[]) => values.map((d) => d.toLowerCase());
	return { all: lower(days.all), today: lower(days.today) };
}

/**
 * 見出しの節から、未チェックのチェックボックスを子の行ごと取り出し、1段インデントして返す。
 * チェック済みや普通の項目、本文は、子ごと飛ばす。
 * 曜日だけを書いたバレットは、どの深さでも、今日の曜日ならその行の代わりに子の行を使い、違う曜日なら子ごと外す
 */
export function openSteps(data: string, heading: string, days = NO_DAYS): string[] {
	return collectSteps(
		sectionLines(data, heading).filter((line) => !isBlank(line)),
		normalizeDays(days),
	);
}

const indentOf = (line: string) => /^[ \t]*/.exec(line)?.[0].length ?? 0;

/**
 * 曜日だけを書いたバレット（チェックボックスでないもの）なら、今日の曜日か。曜日の項目でなければ null。
 * 毎日・平日・休日も書ける。カンマか読点で区切って複数書ける（すべて書ける値のときだけ）
 */
function weekdayItem(line: string, days: StepDays): 'today' | 'other' | null {
	if (OPEN_CHECKBOX.test(line)) return null;
	const m = /^[ \t]*[-*+] (.*)$/.exec(line);
	const names = (m ? plainText(m[1] ?? '').toLowerCase() : '')
		.split(/[,、]/)
		.map((s) => s.trim())
		.filter((s) => s !== '');
	if (names.length === 0 || !names.every((n) => days.all.includes(n))) return null;
	return names.some((n) => days.today.includes(n)) ? 'today' : 'other';
}

/** 項目ごとに、その行と子の行（インデントが深い後続の行）に分ける */
function splitItems(lines: string[]): { line: string; base: number; children: string[] }[] {
	const items = [];
	let i = 0;
	while (i < lines.length) {
		const line = lines[i] ?? '';
		const base = indentOf(line);
		let end = i + 1;
		while (end < lines.length && indentOf(lines[end] ?? '') > base) end++;
		items.push({ line, base, children: lines.slice(i + 1, end) });
		i = end;
	}
	return items;
}

/**
 * openSteps の本体（空行は除いてある）。今日の曜日の項目は、その子の行を同じように読む（複数あれば上から順に）。
 * 普通の項目は、子の中の今日の曜日の項目だけを読む
 */
function collectSteps(lines: string[], days: StepDays): string[] {
	const result: string[] = [];
	for (const { line, base, children } of splitItems(lines)) {
		const day = weekdayItem(line, days);
		if (day === 'today') {
			result.push(...collectSteps(children, days));
		} else if (day === null && OPEN_CHECKBOX.test(line)) {
			result.push(...[line, ...unwrapWeekdays(children, days)].map((l) => `\t${l.slice(base)}`));
		} else if (day === null && !/^[ \t]*[-*+] \[.\]/.test(line)) {
			// 普通の項目（チェック済みは子ごと飛ばす）
			result.push(...collectSteps(todayItems(children, days), days));
		}
	}
	return result;
}

/** 普通の項目の子から、今日の曜日の項目（どの深さでも）だけを、子の行ごと取り出す */
function todayItems(lines: string[], days: StepDays): string[] {
	const result: string[] = [];
	for (const { line, children } of splitItems(lines)) {
		const day = weekdayItem(line, days);
		if (day === 'today') result.push(line, ...children);
		else if (day === null && !/^[ \t]*[-*+] \[.\]/.test(line)) result.push(...todayItems(children, days));
	}
	return result;
}

/**
 * コピーするチェックボックスの子の行で、曜日の項目を処理する。今日の曜日なら、その行の代わりに子の行を
 * 曜日の行の深さに上げて使い、違う曜日なら子ごと外す。ほかの行はそのまま（チェック済みも含めて）
 */
function unwrapWeekdays(lines: string[], days: StepDays): string[] {
	const result: string[] = [];
	for (const { line, base, children } of splitItems(lines)) {
		const day = weekdayItem(line, days);
		if (day === 'other') continue;
		if (day === null) {
			result.push(line, ...unwrapWeekdays(children, days));
			continue;
		}
		const inner = unwrapWeekdays(children, days);
		const depth = indentOf(children[0] ?? '');
		result.push(...inner.map((l) => line.slice(0, base) + l.slice(depth)));
	}
	return result;
}

/** Markdown の記法を外して、見える文字だけにする（タスク一覧の表示名用）。タグはそのまま */
export function plainText(md: string): string {
	return (
		md
			// 埋め込みと画像は消す
			.replace(/!\[\[[^\]]*\]\]/g, '')
			.replace(/!\[[^\]]*\]\([^)]*\)/g, '')
			// ウィキリンクは別名、なければリンク先
			.replace(/\[\[[^\]|]*\|([^\]]*)\]\]/g, '$1')
			.replace(/\[\[([^\]]*)\]\]/g, '$1')
			// 脚注は消し、リンクは表示する文字、自動リンクは URL
			.replace(/\[\^[^\]]*\]/g, '')
			.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
			.replace(/<(https?:\/\/[^>]+)>/g, '$1')
			// HTML タグは消す
			.replace(/<\/?[A-Za-z][^>]*>/g, '')
			// コード、太字、取り消し線、ハイライト、斜体は中身だけ
			.replace(/`([^`]*)`/g, '$1')
			.replace(/(\*\*|~~|==)(.+?)\1/g, '$2')
			.replace(/\*([^*]+)\*/g, '$1')
			// _ は単語の途中（snake_case）を壊さないよう、前後が英数字でないときだけ
			.replace(/(^|[^A-Za-z0-9])(__?)([^_]+?)\2(?![A-Za-z0-9])/g, '$1$3')
			.replace(/\s+/g, ' ')
			.trim()
	);
}

/** 節の中で、文字のある一番上の未チェックのチェックボックス（インデントは問わない）の位置と文字列 */
function findOpenItem(section: string[]): { index: number; text: string } | null {
	for (const [index, line] of section.entries()) {
		const m = OPEN_CHECKBOX.exec(line);
		const text = m ? plainText(line.slice(m[0].length)) : '';
		if (text !== '') return { index, text };
	}
	return null;
}

/**
 * 表示名の見出しの節の行（空行は除く）。曜日だけを書いたバレットは、どの深さでも、
 * 今日の曜日ならその行を消して子の行を上げ、違う曜日なら子ごと消す
 */
function itemSection(data: string, heading: string, days: Weekdays): string[] {
	return unwrapWeekdays(
		sectionLines(data, heading).filter((line) => !isBlank(line)),
		normalizeDays(days),
	);
}

/** 見出しの節で、一番上の未チェックのチェックボックスの文字列（インデントは問わない）。なければ null */
export function firstOpenItem(data: string, heading: string, days = NO_DAYS): string | null {
	return findOpenItem(itemSection(data, heading, days))?.text ?? null;
}

/**
 * firstOpenItem と同じ項目を、子の行ごと取り出し、1段インデントして返す（親の項目は含めない）。
 * なければ空
 */
export function firstOpenBlock(data: string, heading: string, days = NO_DAYS): string[] {
	const section = itemSection(data, heading, days);
	const found = findOpenItem(section);
	if (!found) return [];
	const base = indentOf(section[found.index] ?? '');
	let end = found.index + 1;
	while (end < section.length && indentOf(section[end] ?? '') > base) end++;
	return section.slice(found.index, end).map((l) => `\t${l.slice(base)}`);
}

/** 「## 見出し」の節の末尾に1行追加する。見出しがなければ作る */
export function insertUnderHeading(
	data: string,
	slot: TimeSlot,
	slots: TimeSlot[],
	line: string,
): Inserted {
	const lines = data.split('\n');
	const headings = findHeadings(lines);

	// 見出しがある場合：次の同レベル以上の見出しの直前（末尾の空行は詰める）。
	// 末尾の空の箇条書きは消し、空行は追記した行の後ろに残す
	const target = headings.find((h) => h.level === 2 && h.text === slot.heading);
	if (target) {
		const next = headings.find((h) => h.index > target.index && h.level <= 2);
		const stop = next ? next.index : lines.length;
		let end = stop;
		while (end > target.index + 1 && isSpace(lines[end - 1])) end--;
		lines.splice(end, stop - end, line, ...lines.slice(end, stop).filter(isBlank));
		return { data: lines.join('\n'), line: end };
	}

	// 見出しがない場合：後の時間帯の見出しがあればその前に、なければ末尾に作る。
	// 直前の空行と空の箇条書きは詰めてから、見出しの上（ファイルの先頭でなければ）と下に空行を1つずつ入れる。
	// 最後の空行は、後の見出しの前の空行か、ファイルの末尾の改行になる
	const block = (start: number) => [...(start > 0 ? [''] : []), `## ${slot.heading}`, '', line, ''];
	const later = new Set(slots.slice(slots.indexOf(slot) + 1).map((s) => s.heading));
	const laterHeading = headings.find((h) => h.level === 2 && later.has(h.text));
	if (laterHeading) {
		let start = laterHeading.index;
		while (start > 0 && isSpace(lines[start - 1])) start--;
		const added = block(start);
		lines.splice(start, laterHeading.index - start, ...added);
		return { data: lines.join('\n'), line: start + added.indexOf(line) };
	}

	while (lines.length > 0 && isSpace(lines[lines.length - 1])) lines.pop();
	const start = lines.length;
	const added = block(start);
	lines.push(...added);
	return { data: lines.join('\n'), line: start + added.indexOf(line) };
}

/**
 * 見出し（レベルは問わない）の節の最後の内容の行のすぐ下に、空行を挟まずに文字列を入れる。
 * 節の末尾の空行は、入れた文字列の後ろに残す。
 * 見出しがなければ、本文の最後の内容の行のすぐ下に「## 見出し」を作って入れる（見出しが空なら作らない）
 */
export function appendToSection(data: string, heading: string, text: string): string {
	const lines = data.split('\n');
	const headings = findHeadings(lines);
	const target = heading === '' ? undefined : headings.find((h) => h.text === heading);
	if (target) {
		const next = headings.find((h) => h.index > target.index && h.level <= target.level);
		let end = next ? next.index : lines.length;
		while (end > target.index + 1 && isBlank(lines[end - 1])) end--;
		lines.splice(end, 0, ...text.split('\n'));
		return lines.join('\n');
	}

	const block = heading === '' ? text : `## ${heading}\n${text}`;
	// 最後の内容の行の改行から後（末尾の空行を含む）
	const m = /\n(?:[ \t]*\n)*[ \t]*$/.exec(data);
	const head = m ? data.slice(0, m.index) : data;
	const tail = m ? data.slice(m.index) : '\n';
	return head === '' ? `${block}${tail}` : `${head}\n${block}${tail}`;
}
