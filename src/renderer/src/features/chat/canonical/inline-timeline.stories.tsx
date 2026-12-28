import type { Meta, StoryObj } from "@storybook/react";
import { InlineTimeline } from "./inline-timeline";
import type { Timeline } from "./inline-ui-parts";

type TimelineStoryArgs = {
	value: Timeline;
	width: number;
	dir?: "ltr" | "rtl";
	lang?: string;
	theme?: string;
	locale?: string;
};

const meta = {
	title: "Chat/Inline timeline", // i18n: ignore synthetic storybook navigation label
	component: InlineTimeline,
	parameters: { layout: "fullscreen" },
	render: (args: TimelineStoryArgs) => (
		<div style={{ padding: 24, background: "var(--color-canvas)" }}>
			<div
				className="lo-markdown"
				dir={args.dir}
				lang={args.lang}
				style={{ width: args.width, maxWidth: "100%" }}
			>
				<InlineTimeline value={args.value} />
			</div>
		</div>
	),
} satisfies Meta<TimelineStoryArgs>;
export default meta;
type Story = StoryObj<typeof meta>;

const workersRights: Timeline = {
	type: "timeline",
	title: "Industrial Revolution to Workers' Rights", // i18n: ignore synthetic story copy
	events: [
		{
			date: "1802", // i18n: ignore synthetic story copy
			label: "Health and Morals of Apprentices Act", // i18n: ignore synthetic story copy
			description:
				"First British factory law; capped child apprentices' hours on paper, but relied on magistrates and went largely unenforced.", // i18n: ignore synthetic story copy
		},
		{
			date: "1819", // i18n: ignore synthetic story copy
			label: "Cotton Mills Act", // i18n: ignore synthetic story copy
			description:
				"Banned employment of children under nine in cotton mills; still no public inspectorate to check compliance.", // i18n: ignore synthetic story copy
		},
		{
			date: "1831", // i18n: ignore synthetic story copy
			label: "Swing riots and reform agitation", // i18n: ignore synthetic story copy
			description:
				"Rural labour unrest and urban reform campaigns pressed parliament toward institutional oversight.", // i18n: ignore synthetic story copy
		},
		{
			date: "1833", // i18n: ignore synthetic story copy
			label: "Factory Act + inspectors", // i18n: ignore synthetic story copy
			description:
				"First effective factory inspectors appointed, with legal authority to enter mills and enforce age and hour limits.", // i18n: ignore synthetic story copy
		},
		{
			date: "1842", // i18n: ignore synthetic story copy
			label: "Mines Act", // i18n: ignore synthetic story copy
			description:
				"Prohibited underground work by women and girls and by boys under ten after the Children's Employment Commission report.", // i18n: ignore synthetic story copy
		},
		{
			date: "1844", // i18n: ignore synthetic story copy
			label: "Factory Act half-time system", // i18n: ignore synthetic story copy
			description:
				"Introduced half-time schooling and labour for children and a twelve-hour working day for women.", // i18n: ignore synthetic story copy
		},
		{
			date: "1847", // i18n: ignore synthetic story copy
			label: "Ten Hours Act", // i18n: ignore synthetic story copy
			description:
				"Limited women and young persons to ten hours a day in textile mills after decades of the ten-hour movement.", // i18n: ignore synthetic story copy
		},
		{
			date: "1850", // i18n: ignore synthetic story copy
			label: "Factory Act amendment", // i18n: ignore synthetic story copy
			description:
				"Fixed mill working hours between set morning and evening limits and regulated meal intervals to close evasion loopholes.", // i18n: ignore synthetic story copy
		},
		{
			date: "1864", // i18n: ignore synthetic story copy
			label: "Extension beyond textiles", // i18n: ignore synthetic story copy
			description:
				"Factory inspection widened to match-making, pottery and other hazardous trades exposed by medical evidence.", // i18n: ignore synthetic story copy
		},
		{
			date: "1871", // i18n: ignore synthetic story copy
			label: "Trade Union Act", // i18n: ignore synthetic story copy
			description:
				"Gave registered trade unions legal status and protected their funds, reversing decades of criminal restraint.", // i18n: ignore synthetic story copy
		},
		{
			date: "1875", // i18n: ignore synthetic story copy
			label: "Conspiracy and Protection of Property Act", // i18n: ignore synthetic story copy
			description:
				"Decriminalised peaceful picketing and collective bargaining so unions could negotiate without conspiracy charges.", // i18n: ignore synthetic story copy
		},
		{
			date: "1884", // i18n: ignore synthetic story copy
			label: "Third Reform Act", // i18n: ignore synthetic story copy
			description:
				"Extended the parliamentary franchise to most working-class men across borough and county constituencies.", // i18n: ignore synthetic story copy
		},
		{
			date: "1897", // i18n: ignore synthetic story copy
			label: "Workmen's Compensation Act", // i18n: ignore synthetic story copy
			description:
				"Established statutory compensation for industrial injury without requiring injured workers to prove employer negligence.", // i18n: ignore synthetic story copy
		},
		{
			date: "1908", // i18n: ignore synthetic story copy
			label: "Old Age Pensions and Children's Act", // i18n: ignore synthetic story copy
			description:
				"Introduced non-contributory state pensions and consolidated protections for children's welfare and schooling.", // i18n: ignore synthetic story copy
		},
		{
			date: "1912", // i18n: ignore synthetic story copy
			label: "Coal Mines Minimum Wage Act", // i18n: ignore synthetic story copy
			description:
				"Created district minimum-wage boards for coal miners after the national coal strike, a first for British statute.", // i18n: ignore synthetic story copy
		},
		{
			date: "1974", // i18n: ignore synthetic story copy
			label: "Health and Safety at Work Act", // i18n: ignore synthetic story copy
			description:
				"Established a comprehensive general duty of care covering almost all workplaces, employers and employees.", // i18n: ignore synthetic story copy
		},
	],
	highlight: ["Factory Act + inspectors", "Trade Union Act", "Ten Hours Act"], // i18n: ignore synthetic story copy
};

const shortValue: Timeline = {
	type: "timeline",
	title: "Three turning points", // i18n: ignore synthetic story copy
	events: [
		{ date: "1802", label: "First Factory Act" }, // i18n: ignore synthetic story copy
		{
			date: "1833", // i18n: ignore synthetic story copy
			label: "Inspectors appointed", // i18n: ignore synthetic story copy
			description:
				"Independent inspectors began visiting textile mills and reporting violations directly to central government.", // i18n: ignore synthetic story copy
		},
		{ date: "1847", label: "Ten-hour working day" }, // i18n: ignore synthetic story copy
	],
	highlight: ["Inspectors appointed"], // i18n: ignore synthetic story copy
};

const arabicValue: Timeline = {
	type: "timeline",
	title: "من الثورة الصناعية إلى حقوق العمال", // i18n: ignore synthetic Arabic story copy
	events: [
		{
			date: "1802", // i18n: ignore synthetic story copy
			label: "قانون صحة وأخلاق المتدربين", // i18n: ignore synthetic Arabic story copy
			description:
				"أول قانون بريطاني لتنظيم المصانع؛ حدّ من ساعات عمل الأطفال على الورق دون آليات تنفيذ فعلية.", // i18n: ignore synthetic Arabic story copy
		},
		{
			date: "1833", // i18n: ignore synthetic Arabic story copy
			label: "تعيين مفتشي المصانع", // i18n: ignore synthetic Arabic story copy
			description:
				"تم تعيين أول مفتشين مستقلين للمصانع مع صلاحية دخول المنشآت وفرض الحدود القانونية لساعات العمل.", // i18n: ignore synthetic Arabic story copy
		},
		{
			date: "1847", // i18n: ignore synthetic Arabic story copy
			label: "قانون ساعات العمل العشر", // i18n: ignore synthetic Arabic story copy
			description:
				"حُدِّدت ساعات عمل النساء واليافعين بعشر ساعات يومياً في مصانع النسيج.", // i18n: ignore synthetic Arabic story copy
		},
		{
			date: "1871", // i18n: ignore synthetic Arabic story copy
			label: "قانون النقابات العمالية", // i18n: ignore synthetic Arabic story copy
			description:
				"منح النقابات العمالية المسجلة الشخصية القانونية وحمى أموالها.", // i18n: ignore synthetic Arabic story copy
		},
		{
			date: "1974", // i18n: ignore synthetic Arabic story copy
			label: "قانون الصحة والسلامة المهنية", // i18n: ignore synthetic Arabic story copy
			description: "أرسى واجب الرعاية العام الشامل لجميع أماكن العمل.", // i18n: ignore synthetic Arabic story copy
		},
	],
	highlight: ["تعيين مفتشي المصانع"], // i18n: ignore synthetic Arabic story copy
};

const urduValue: Timeline = {
	type: "timeline",
	title: "انڈسٹریل انقلاب سے مزدور حقوق تک", // i18n: ignore synthetic Urdu story copy
	events: [
		{
			date: "1802", // i18n: ignore synthetic story copy
			label: "پہلا فیکٹری ایکٹ", // i18n: ignore synthetic Urdu story copy
			description:
				"برطانیہ کا پہلا فیکٹری قانون؛ بچوں کی مشقت کے اوقات کا تعین تو ہوا لیکن نفاذ کا کوئی عملی نظام نہیں تھا۔", // i18n: ignore synthetic Urdu story copy
		},
		{
			date: "1833", // i18n: ignore synthetic Urdu story copy
			label: "فیکٹری انسپکٹرز کی تقرری", // i18n: ignore synthetic Urdu story copy
			description:
				"پہلے مستقل فیکٹری انسپکٹرز مقرر کیے گئے جنہیں فیکٹریاں معائنے کرنے کا اختیار ملا۔", // i18n: ignore synthetic Urdu story copy
		},
		{
			date: "1847", // i18n: ignore synthetic Urdu story copy
			label: "دس گھنٹے کا قانون", // i18n: ignore synthetic Urdu story copy
			description:
				"خاتون اور نوجوان ورکرز کے روزانہ کے اوقاتِ کار کو دس گھنٹے تک محدود کر دیا گیا۔", // i18n: ignore synthetic Urdu story copy
		},
	],
	highlight: ["فیکٹری انسپکٹرز کی تقرری"], // i18n: ignore synthetic Urdu story copy
};

const longDate = `1883-${"x".repeat(59)}`; // i18n: ignore synthetic stress label
const longLabel =
	"Landmark legislative milestone with unbroken token abcdefghijklmnopqrstuvwxyz0123456789".slice(
		0,
		64,
	); // i18n: ignore synthetic stress label
const longDescription =
	"A".repeat(96) +
	" detailed statutory provision governing working hours, inspections, compensation and enforcement remedies across every industrial district ".repeat(
		2,
	); // i18n: ignore synthetic stress copy
const stressDescription = Array.from(
	{ length: 256 },
	(_, i) => "abcdefghij"[i % 10],
).join("");

const stressEvents = Array.from({ length: 32 }, (_, index) => ({
	date: index % 2 === 0 ? longDate : `Epoch ${index + 1}`, // i18n: ignore synthetic stress label
	label: index % 3 === 0 ? longLabel : `Milestone ${index + 1} label`, // i18n: ignore synthetic stress label
	description:
		index % 4 === 0 ? stressDescription : longDescription.slice(0, 256),
}));

export const WorkersRights: Story = {
	args: { value: workersRights, width: 960, theme: "localOperatorLight" },
};

export const WorkersRightsDark: Story = {
	args: { value: workersRights, width: 960, theme: "localOperatorDark" },
};

export const HighlightScrollInitial: Story = {
	args: {
		value: {
			...workersRights,
			title: "Highlight starts mid-timeline (initial scroll)", // i18n: ignore synthetic story copy
			highlight: [workersRights.events[12].label],
		},
		width: 960,
		theme: "localOperatorDark",
	},
};

export const ShortNoOverflow: Story = {
	args: { value: shortValue, width: 900, theme: "localOperatorLight" },
};

export const NarrowRail: Story = {
	args: { value: workersRights, width: 420, theme: "localOperatorLight" },
};

export const NarrowRtlArabic: Story = {
	args: {
		value: arabicValue,
		width: 420,
		dir: "rtl",
		lang: "ar",
		locale: "ar",
		theme: "localOperatorLight",
	},
};

export const RtlArabic: Story = {
	args: {
		value: arabicValue,
		width: 960,
		dir: "rtl",
		lang: "ar",
		locale: "ar",
		theme: "localOperatorLight",
	},
};

export const RtlUrdu: Story = {
	args: {
		value: urduValue,
		width: 960,
		dir: "rtl",
		lang: "ur",
		locale: "ur",
		theme: "localOperatorLight",
	},
};

export const StressMaxStrings: Story = {
	args: {
		value: {
			type: "timeline",
			title:
				"Maximum-length stress timeline with a very long title that tests toolbar clearance and wrapping behaviour", // i18n: ignore synthetic stress title
			events: stressEvents,
			highlight: [longLabel, "Unmatched highlight name"], // i18n: ignore synthetic stress label
		},
		width: 760,
		theme: "localOperatorLight",
	},
};

export const StressNarrow: Story = {
	args: {
		value: {
			type: "timeline",
			title: "Maximum-length narrow stress", // i18n: ignore synthetic stress title
			events: stressEvents,
			highlight: [longLabel],
		},
		width: 320,
		theme: "localOperatorLight",
	},
};

export const NoHighlight: Story = {
	args: {
		value: {
			...shortValue,
			highlight: undefined,
		},
		width: 900,
		theme: "localOperatorLight",
	},
};

export const DuplicateLabels: Story = {
	args: {
		value: {
			type: "timeline",
			title: "Repeating session labels", // i18n: ignore synthetic story copy
			events: [
				{
					date: "Day 1",
					label: "Committee hearing",
					description: "Opening evidence session.",
				}, // i18n: ignore synthetic story copy
				{
					date: "Day 2",
					label: "Vote",
					description: "First reading passed narrowly.",
				}, // i18n: ignore synthetic story copy
				{
					date: "Day 3",
					label: "Committee hearing",
					description: "Amendments debated and adopted.",
				}, // i18n: ignore synthetic story copy
				{ date: "Day 4", label: "Royal assent" }, // i18n: ignore synthetic story copy
			],
			highlight: [" Committee hearing "], // i18n: ignore synthetic story copy
		},
		width: 1024,
		theme: "localOperatorLight",
	},
};
