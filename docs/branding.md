# Branding and design system

The visual and verbal system for the Local Operator desktop app, and the rules
that keep it consistent as it changes.

This is the app-side companion to the design kit at
`damianvtran/local-operator-design` — the home of record for the brand — of
which this repository vendors a pinned slice under
[`docs/design-kit/`](./design-kit/README.md). Where the two disagree about the
brand, the kit wins; where they disagree about *how a desktop app should
behave*, this file wins, because a tool read for hours at arm's length is not a
page read once.

**Read this before changing any visual surface.** The parts of this system that
are enforceable are enforced by `pnpm check-themes`; the rest is here because a
rule nobody wrote down gets re-litigated every quarter and re-broken every
release.

---

## 0. The one sentence

> The audience has used a chat assistant. They have not used a build tool.

Every rule below follows from that. The app runs agents that write and execute
code on your own machine — genuinely technical machinery — for people who
describe their problem in a sentence. The interface's job is to make the
machinery *legible* without making it the subject.

The failure mode this system exists to prevent is an app that looks like a
terminal wearing a GUI: dense chrome, monospace everywhere, every internal step
of the agent's reasoning shown at equal weight to the answer.

---

## 1. Architecture: where colour comes from

One source, two consumers. Do not add a third.

```mermaid
graph LR
  K["damianvtran/local-operator-design<br/>the kit, pinned v1.2.0"] -->|"brand values — the two<br/>localOperator* palettes only"| A["palettes/*.ts<br/>ThemePalette x59"]
  K -.->|"vendored slice<br/>docs/design-kit/"| F["check-design-kit.mjs<br/>the parity gate"]
  A --> B["createBaseTheme()<br/>MUI, hex values"]
  A --> C["generate-theme-css.mjs<br/>--lo-* variables"]
  C --> D["styles/index.css<br/>@theme role utilities"]
  A --> E["contrast-contract.mjs<br/>the floors"]
  A --> F
```

The kit is **upstream** of the brand values, not a parallel source. It feeds
only the two `localOperator*` palettes — the other fifty-seven are
community-owned identities the kit never authors — and it arrives here as the
pinned slice under `docs/design-kit/`. "One source, two consumers. Do not add a
third." still stands for the app's internal pipeline: `palettes/*.ts` remains
the single source the app renders from, and the parity gate is an additional
*consumer* of that source.

- **`src/renderer/src/shared/themes/palettes/*.ts`** — the single source of
  truth. Fifty-nine `ThemePalette` objects, 38 roles each, every value a literal
  string.
- **MUI** consumes them as hex, because roughly 299 `alpha()` call sites need a
  real colour and cannot take a `var()`. This half shrinks as the port
  continues.
- **Tailwind** consumes generated CSS variables. `pnpm gen-themes` writes
  `styles/themes.generated.css`; never hand-edit it.
- **`pnpm check-themes`** verifies the generated file is current and that every
  palette clears the floors in § 3.
- **The kit is upstream, pinned in [`docs/design-kit/`](./design-kit/README.md)** —
  a locked slice of `app-family.json`, `divergences.json` and `LICENSE`.
  `scripts/check-design-kit.mjs`, the third step of `pnpm check-themes`, proves
  the slice equals the kit at the pinned ref and that both `localOperator*`
  palettes re-derive to it. Pins move only by a deliberate pin-bump PR recording
  its reason, and a sanctioned departure from the kit is recorded in the kit's
  `divergences.json` before it lands here — never edited into the slice.

The theme provider sets `document.documentElement.dataset.theme`. That attribute
is what every Tailwind role utility resolves against — without it, the ported
half of the app renders unthemed.

### Why roles rather than colours

Fifty-nine themes are user-selectable, and a "Dracula" theme is a promise to a
user.
Overriding community palettes with brand green would break exactly the users who
chose them. So the brand ports as **roles with contrast floors**, not as values:
the two `localOperator*` palettes *are* the brand, and the other fifty-seven
only have to satisfy the contract while keeping their own identity.

A component never names a colour. It names a role — `bg-surface`,
`text-ink-muted`, `border-control` — and the theme decides what that is.

---

## 2. Colour

**Settings navigation is a local exception to persistent row selection.** Its
current and inactive destinations reveal the same `surface` ground at rest and
share `rowHover` under the pointer. The current page uses `ink`, semibold text,
an accent glyph and a small decorative accent dot in the existing gutter;
`aria-current="page"` conveys that state nonvisually. The dot remains in the
collapsed icon rail and takes no layout space. This keeps the requested
continuous, borderless surface without weakening chat's selected-row treatment.

**The Team Bridge rail extends that exception to its glyph (C4, 2026-11-04).**
A selected rail row keeps the shared `rowSelected` ground (`rowCurrent`) and
its leading kind glyph (`#`, people, `@`) turns `text-accent`, so the current
conversation is found by a glance down a rail of twenty rows rather than by a
4 ΔE00 fill alone. Ground, not hue, is still the state; the glyph is the
accent's "active state" spend on that screen. Asserted as the `team bridge
selected rail glyph` graphic row (accent on `rowSelected`, 3:1).

**A message that mentions the reader gets no row treatment (C3, revised
2026-11-04).** It once wore an inset `accentWash` box and a 2px `accent`
leading bar; the operator rejected both as visual noise. The inline token's
viewer `warning` ink is what says "this is about you", so the row rests and
hovers like every other message row.

### The four grounds

`canvas` (page) → `surface` (cards, panels, inputs) → `elevated` (menus,
popovers, tooltips, hovered rows), plus `sunken` (wells, tracks, code grounds)
recessed below canvas.

#### The ground floors, and the ladder above them

A page ground is not a taste call. It is the surface the transcript is read on
for hours, so it has a floor rather than a band with discretion:

| Rule | Value |
|---|---|
| dark `canvas` | **hard floor L\* 9**, **hard ceiling L\* 15**, target band 9–13 — three palettes sit above the target inside the ceiling, at `catppuccinFrappe` 14.97, `nord` 14.60, `everforest` 14.17 |
| light `canvas` | **ceiling L\* 94** |
| dark `elevated` | **ceiling L\* 22** |
| light `sunken` | **floor L\* 80** |
| `canvas` → `surface` | **+2.5 to +5.0 `L*`** |
| `surface` → `elevated` | **+2.5 to +6.0 `L*`** |
| `canvas` → `sunken` (down) | **1.5 to 6.0 `L*`** |

Why 9 to 15 (2026-11-03). The floor was L\* 12 until the operator reported the
opposite of the report that set it: "dark mode isn't that dark, it shouldn't be
overly dark but it should be maybe a bit darker in tone". The median dark canvas
then measured L\* 15.1. The floor of 9 sits between the two apps the request
names, measured from their own grounds: Discord's 2025 chat `#1A1A1E` (L\* 9.42)
and Slack's dark `#1A1D21` (L\* 10.62). That is still nearly double GitHub Dark's
`#0D1117` (4.95), so the earlier near-black report (8 of the 41 dark palettes
below L\* 5, `obsidian` at 2.51) stays closed; only `sunken` and `media-surface`
go lower, as recesses. The ink budget allows it without moving an ink: darker
grounds only raise ink contrast, and the re-light measured 0 ink-floor failures
across the 41 dark palettes.

The ceiling of 15 is not a clamp. Every dark palette was re-lit by one
proportional map, `L*_new = 9 + 0.6 × (L*_old − 12)` (12 → 9, 22 → 15). The map
preserves each theme's order and spacing; the hand re-solves move 34 canvases
off it by up to ±1.04 L\*, which inverts 45 of the 820 dark pairs (the widest by
0.96 L\*). Every inverted pair is still held apart by the fleet's pair rules. A clamp
into 9–13 would have stacked a third of the fleet on the ceiling. That is the
"the themes have all gone the same grey" regression the contract's fleet section
guards. The design spec proposed 9–13; the 15 ceiling is that widening, and
the median lands at L\* 10.96, inside the 9–13 target. Theme identity at the
darker `L*` is carried by hue and chroma, which the map holds.

Why the maximums as well: an unbounded top step is what makes the ink budget
unaffordable. At `elevated` L\* 34 an `ink-dim` at 5:1 needs L\* 85, and the
ink/hover distinction disappears into the top of the ramp. With the canvas at
most 15, `elevated` 22 holds the ladder to the band's proportions. The light cap
is the same arithmetic from the other end (`elevated` at L\* 100 is the end of
sRGB's ramp, and the minimum spread is 2.5 + 2.5).

**Lifting a ramp moves lightness only.** A ground is re-solved by holding its own
`a` and `b` at a new `L*`, so a theme keeps its hue and its chroma class and
changes only how light it is; chroma is scaled only where sRGB forces it. The cost
is real and recorded rather than argued away: the four palettes whose upstream
identity *is* near-black — `obsidian`, `tron`, `matrix`, `dune` — lose the black
and keep the family. `obsidian` is the clearest case: zinc 950 becomes
zinc-900-ish monochrome (L\* 12 at the legibility pass, 9.3 after the darker-grounds re-light), with its h290 blue lean and no manufactured
chroma.

**The grounds never move alone.** Raising a dark ground raises the luminance every
ink is measured against, so an ink that cleared its floor can fail it after:
`localOperatorDark`'s `ink-dim` measures 4.61:1 on `elevated` as shipped, 3.86:1 on
that same ink once the ground rises, and 5.02:1 only because the ink is re-authored
with it. `border-control` and each semantic `-border` are the same story from the
other side — a lifted `elevated` costs the edge its contrast, and left where they
stood they fail 3:1 on it in eight palettes. So the ramp, the inks and the edges
land in one change, and a change that lifts grounds without them makes the reading
worse rather than better.

**One more ground behaves like one, for text's sake.** `accent-wash` and the two row-state roles are already required roles, and all three
now carry the ink floors (§ 3):
they are where a keycap on a selected row, a chip label and a reading button on its
own hover are actually read, and neither was measured before the legibility pass —
which is how `ink-dim` came to sit at 3.91:1 on a selected row in `cyberpunk` with
every gate green.

**The user message block's fill is a role of its own.** A static, softer version
of the Nested dock's top sheen sits over the user text bubble and the expanded
Overview panel (including its overlay), not sent media or the minimized control.
It adds no shadow or border, leaves each fill and glass veil intact and drops
out in forced colours. `message-surface` is the block's own surface — not a
fifth ground and not a state: the fill **is** the block's
boundary (the border D10 retired was "the third and loudest mark on the quietest object
in the transcript"), so it carries a findability floor of its own — **ΔE00 4.0 off the
canvas** it is drawn on, with a **≥ 2.5 `L*`** step — authored as the first clearing step along
`surface` toward `elevated`, or `surface` itself where that already clears the floor. It
is not `surface` because that role is the app's shared panel ground, bounded by the
ladder (2.5–5.0 `L*`) and moving every card and panel with it: on the palettes where its
step lands low (sage 2.05, `catppuccinMacchiato` 2.08, `oneLight` 2.10 ΔE00) the block's
only boundary was a fill a reader cannot see — the operator's report that "the contrast
between the user message background and the chat background is quite poor on some
themes". 4.0 sits at or below the step the same column's composer carries
(`elevated`/`canvas`, 4.17 at its fleet worst) on all but one of the 59 palettes -
`catppuccinFrappe`'s block steps 4.26 against its composer's 4.23, 0.03 over and
below any perceptual step - so the block reads as the quietest object on the
screen, that single exception stated rather than rounded away.

**The media tile's fill is a role of its own.** `media-surface` is the borderless
condensed strip tile's ground — not a fifth ground and not a state: the tile draws
**no edge at rest** (the ring went at the operator's ask; it returns only on hover
and keyboard focus, the states in which the tile is a control), so the fill **is**
the tile's extent — and the shared `sunken` well could not carry it, measuring below
ΔE00 4.0 off the canvas on **55 of the 59** palettes and bottoming at **2.00**
(`iceberg`, `neonNoir`; the 56th mover, `synth`, clears ΔE00 9.03 and moves for the
lightness half alone), which is the tile a page-toned picture had. It carries its
own findability floor — **ΔE00 4.0 off the canvas** it is drawn on, with a **≥ 2.5
`L*`** step in magnitude — authored as the first clearing step along `canvas` →
`sunken` continued **away from the canvas** (the palette's own recessed ramp), or
`sunken` itself where that already clears the floor (three palettes: `ayuMirage`,
`duskfox`, `forest`). The direction is the object: a slot is a well, so its fill
deepens away from canvas; stepping up the ladder would cross `canvas` and make it a
raised plate. 4.0 is the floor for the smallest mark the eye must find, and at a
picture that fills the slot the well's whole visible extent IS that small — a ~1px
ring at the picture's edge and corners — which is why the 1px-mark floor is the
right one rather than the field floor. The returning edge (`border-control`, ≥ 3:1
on every ground — the OUTER pairing, the side the silhouette is read against;
against the fill it measures below 3:1 on ten light palettes and is deliberately
not asserted, see the role's doc) stays the stronger, state-only cue.

There are **two state roles, and each is a rung of the panel's own ladder**: `rowHover`,
the fill of the row under the pointer, and `rowSelected`, the fill of the row the
reader is currently ON. Both are **steps of the panel's own colour, at the panel's own
hue** — the operator's ask, and the correction of the rule that preceded it: the roles
used to be tints of the palette's own `accent` hue, which is more than 45° off the panel
it is painted on in **25 of the 59** palettes (`kanagawaLotus` 176°, `solarizedLight`
168°, `arcade` 158°), so a fill could read as a different colour from the thing it was a
state of — a green plane with a green leading bar on `localOperatorDark`'s warm brown
panel.

**The brightening is the carrier and the colour is a whisper riding on it**, and the
whisper comes from the backdrop, which is the only source that cannot be off-colour: the
hover carries **60% of the panel's cast** (floored at C* 2.5, capped at the panel's own),
and the selection carries **the panel's cast plus up to 4** (floored at C* 5.0, capped at
24). Both take the `L*` step the three ink floors allow, capped at 5.0 `L*` for the
selection; the hover spends **65% of the selection's step**, walked down until the pair's
rank clears 1.0 `L*`. Measured across the fleet: the hover's step goes from a median 1.61
to 3.09 on dark and 1.60 to 3.25 on light, and the selection stays at the cap (4.70 →
4.76 dark, 4.87 → 5.00 light) because it was already spending it. That is the operator's
clause 2: the shipped hover spent **30%** of the `L*` it was allowed.

**Why the axis had to change, in one measurement.** The band the roles were authored to —
ΔE00 4.0 or better off `surface` — **cannot be bought on lightness**: holding the hue and
the chroma at the panel's own and taking the largest step the inks allow, it reaches 4.0
on only **40 of the 59** palettes and bottoms at 2.08. The shipped rule met its own band by
leaving the panel's colour family, which is the operator's report; that band is therefore
**withdrawn rather than lowered**, and what replaces it is the file's own field floor
(ΔE00 2.0 off `surface`, so a fill literally indistinguishable from its panel still fails)
plus the two step floors and the two rank floors below. The trade is stated: the achieved
band's median falls from 6.50 to 3.81 on the hover and from 10.95 to 4.26 on the selection.

**The fill now ranks the pair, and that is the change of contract.** `rowSelected` used to
be the SUPPORTING role: what said "you are here" was a **2px `accent` bar on the row's
leading edge** plus `font-medium`, so the fill only had to be findable. The **bar is
removed** — the operator asked for it, and its square overlay painted over `rowStyle`'s
`rounded-md`, which is what squared the row's leading edge and what "restore the left
rounding" was about (the 6px radius never moved). So the fill carries the ranking: **at
least 1.0 `L*`** beyond the hover and **at least 2.0 `C*`** of cast more than it, with
`font-medium` as the non-colour half. The `C*` rank is the axis that costs nothing — `L*`
determines relative luminance, so contrast ratios are blind to chroma — and the fleet's
chroma rank now runs **2.50–11.46** where it was often *inverted* (the hover desaturating
while the selection did not). Measured across the 59: the pair runs 2.15–7.01 ΔE00 (median
6.01) and ranks 0.94–2.03 `L*` (median 1.62). The two POPUP bars (`slash-commands`,
`at-picker`) **stay**: their row is the one Enter will apply, in a transient popup where
the keyboard has no other mark.

**Two collision floors are withdrawn with the bar, and the risk is stated.** A fill that
is the panel's own colour one step up **is** a rung of the ladder it sits on, so
`rowSelected` and `rowHover` are no longer held ΔE00 1.0 clear of `canvas`, `elevated` and
`sunken` (measured: 7 of the 59 breach it under the rule, where the values it replaces
escaped only by being rotated to another hue). A selected row can therefore be the same
colour as a dialog's ground or an input well; they are never adjacent inside one list —
this panel's own `elevated` use is the `· lopdev` cap and the `⋯` button, both text-sized
rather than full-width rows — and the `sunken`-versus-row pair in § 3 is withdrawn with it.

**Seven palettes are a CLASS and seven rows are LEDGERS, and no floor is widened.** A
palette whose **panel** carries less than C* 2.0 has no cast of its own for a state to be
a state *of*, so it takes the `accent`'s hue and the rule's absolute cast floors, and the
wash proximity is not asserted — seven members (`githubLight`, `gruvbox`,
`highContrastLight`, `iceberg`, `linen`, `oneLight`, `tokyoNightDay`), routed by
derivation rather than by name (`ROW_STATE_NEUTRAL_PANEL`), and none of them uses the
class's relaxed pair floor (their pairs run 2.15–3.71). The rule's own shortfalls are
carried as named, re-measured rows in `scripts/contrast-contract.mjs`: one geometry row
(`synth`, whose panel carries C* 26.83 against the rule's flat cap of 24, so its selection
sits at the cap) and six measured shortfalls, each naming the floor that refuses it —
three light-family hovers whose CIEDE2000 `S_l` term divides a legal step below the field
floor (`ayuLight` 1.95, `dune` 1.91, `rosePineDawn` 1.67), one pair the ink floors leave
no lightness room to rank (`catppuccinMacchiato`, 0.94 `L*`), and two washes
(`gruvboxLight` 1.44, `obsidian` 1.38). Every row fails the gate if it is no longer
needed, and a palette in the geometry position with no row fails it outright.

**No palette may spend a floor to buy a band.** The above is the whole of the trade: the
class and the seven ledger rows are the only named relaxations, each carrying its
measurement — see `docs/evidence/row-states-refined/README.md` for the frames and
`scripts/contrast-contract.mjs` for the numbers behind each bound.

A selection is a mark on a panel, not a hole in it: `sunken` is always recessed
and measures 3.75–14.94 from `surface`, which is a dark box rather than a
highlight, and it is the role 97 `*-sunken` utility occurrences across 66 files
under `src/renderer` depend on being deep (85 live class usages and 12 inside
prose, the palettes and the generated stylesheet excluded).

**There is no boundary on a current row, and that is a decision with a
measurement behind it.** An earlier round drew a 1px `outline-control` ring
beside the ground, and it is retired: `border-control` is § 2's *sole visual
boundary of an input, select, checkbox or outlined button* and a nav row is none
of those; no other role in the system carries a 3:1 structural floor; and the
ring rendered with the search field's own ink, height and radius one line below
the field itself, so the current row read as a filled input — worst on `iceberg`,
where a periwinkle ground inside a navy line reads as a disabled field. The
operator had already had that same boundary removed from the New chat row for the
read it produces. If a selection ever needs a third signal, that is a role this
contract does not have — add it there rather than borrowing one, which is the
rule § 1 states for every other missing value.

`rowSelected` and `rowHover` are not in `check-themes`' `GROUNDS` list, because that
list is the set a control is drawn on one of at a time and every ink and structural
border is measured against all of it; a row still sits INSIDE a `surface` panel. The
contract asserts what the row actually depends on instead: each role against
`surface` at its own band floor of ΔE00 4.0 (so the mark is visible, and so that its
`L*` step runs the right way), against `canvas`, `surface` and `sunken` at the
collision floor of ΔE00 1.0, and `ink` / `ink-muted` / `ink-dim` on both fills at
their usual floors. It does not assert `border-control` on the row: there is no
boundary on it (above).

**The rule a porting author follows**, so a new palette can be derived rather
than tuned: take the `L*` step **first**, at the panel's own hue, in the direction
the mode runs — as far as the ink floors allow — and then buy only the shortfall
to the band's floor of **ΔE00 4.0** on the chroma axis at that same hue. Chroma
may pay a remainder; it may not pay the step. The constraints:

- targets **ΔE00 ≥ 4.0 from `surface`**,
- keeps every ink floor with at least **0.15 of headroom above it** — `ink` ≥
  7:1, `ink-muted` and `ink-dim` ≥ 4.5:1 on the row's own ground, and
  `ink-dim` is the one that usually binds, because the caps and the `· lopdev`
  binding inside a current row are drawn in it — and
- stays **ΔE00 ≥ 2.0 from `elevated` and from `sunken`** (the field floor § 3
  enforces; 2.2 is the target to aim past, being where the original band's
  separation was measured),
- carries the panel's own colour: chroma **at or above the panel's**, and at or
  below **the looser of 1.5x the panel's and the panel's + 4** — the asserted
  ceiling — with the peer round's tighter pair (**1.15x, or the panel's + 1.6**)
  as the target, and
- stays within **12 degrees of the panel's hue** (15 is the outer bound no value
  may exceed; 12 is the tighter of the two rounds' measurements, the point where
  a rotation stops reading as the panel's own colour and starts reading as one the
  theme does not have).

**The band is primary and has no exception.** The operator has reported the
current row twice — grey, then invisible beside a hovered neighbour — and ΔE00
≥ 4.0 from `surface` is what answers that, so no palette trades it away for a
tighter cast. The chroma ceiling is an asserted bound rather than a ledger: the
hover takes at most `ROW_HOVER_CHROMA_OUTER` (0.6) of the palette's `accent`
chroma and the selection at most `ROW_SELECTED_CHROMA_OUTER` (0.75), both capped
at C* 24, and no palette has needed an exemption from either since the roles were
authored — the thirteen ledger rows this section used to carry dissolved into
rules (see `palette-contract.ts`'s `rowSelected` doc for the reconciliation), and
`HIGHLIGHT_CONTINUITY_EXCEPTIONS` is gone with the role it measured.

Four of the twelve still carry a partly chroma-bought step — `dracula` 1.20x the
panel's chroma, `monokai` 1.66x, `obsidian` 1.90x and `iceberg` 3.31x — each
recorded at its own value in its palette. They clear the asserted floor, and they
are what a re-authoring should take next: `iceberg` is where the cost is visible,
because that panel is the least chromatic of the twelve (C* 1.57), so its step
reads as a lavender band rather than a darker row (design round 1, D4). Its
earlier justification — that its recessed ground capped the step — was wrong:
`sunken` sits ΔE00 3.75 from that `surface` and the row still clears it by 2.53.
Those multipliers are quoted against the RETIRED role's ledger and are historical:
the two state roles spend the palette's own `accent` hue at a bounded fraction of
its chroma, so what a reader should carry from this paragraph is the lesson — a
band bought with chroma alone does not answer the report — and not the ratios.

### Floating panels

**The ground provides separation; the shadow supports it.** Use a single
`shadow-overlay` only for surfaces that leave the flow: menus, pickers,
popovers, tooltips, drawers, dialogs and other floating cards. An ordinary
in-flow card that needs to feel raised takes the next ground, not a shadow.
This is why the four grounds must be mutually distinguishable, and why
`check-themes` asserts it.

**A floating surface separates by surface contrast AND elevation — never by a
stroke.** (Operator report, 2026-11-06: a session-list tooltip, the canvas rail's
tooltip, the agent-profile popover and the sidebar overflow menu were each
carrying a rounded 1px lighter-than-surface border, which fights the
borderless-chrome system; the popover added a bordered button inside the bordered
panel. The line was also doing work it could not do well — a hairline measures
1.03–1.18:1 against the panel's own fill, i.e. a boundary of nothing — while the
ambient half of `--shadow-overlay` starts 12px out and left the panel's own edge
bare.) The rule that follows, and it applies to every leave-flow surface:

- **No border on a floating panel.** Menu, context menu, overflow menu, dialog,
  drawer/sheet, popover, tooltip, hovercard, select list — none of them may
  declare `border`, `border-hairline` or `border-control`. A hairline on one of
  these is a regression by construction, not a question of taste. Each shared
  primitive's panel wears `data-lo-floating`, and
  `scripts/floating-surface-no-border.test.mjs` fails on a border utility (on the
  tag or in a class constant it names), a stylesheet border outside the
  forced-colors rule, a focus reset that reaches the panel, a second `shadow-*`
  that would make tailwind-merge drop `shadow-overlay`, or a contact-less
  `--shadow-overlay`. It is a static check; a computed border is a browser
  run's evidence.
- **Give floating panels a quiet, palette-driven finish.** Use a low-contrast
  tone-on-tone gradient on the panel ground. Anchored Model and Effort pickers
  mirror the composer's two-tier material — an outer shell (`surface` on solid,
  canonical `data-glass-overlay` translucency on Window glass) wrapping an inset
  `[data-picker-well]` (`elevated` on solid, deepened/brightened glass well on
  Window glass) — while keeping the shared short finish and `shadow-overlay`.
  The Command Palette (`[data-command-palette]`) adopts the same opaque two-tier
  Composer Sibling material over its modal scrim: a `surface` outer shell with
  the composer shelf's top specular ridge and bottom settling depth wrapping one
  concentric gleaming `[data-palette-well]` (`elevated`), with theme-ink active
  rows (`--palette-active`), danger-wash destructive rows with a 2px leading
  `--lo-danger` pill, a tinted search scope chip, and a borderless outer footer
  tray holding clickable scope pills and the clickable `esc to close` control.
  An optional shallow top gleam fades out before the corners and never traces
  the perimeter. Use the shared primitives, palette roles
  and semantic state treatments, not per-panel hex values or bespoke shadows.
  The finish must not mute text, icons, or focus and checked-state indicators.
- **The boundary is the shadow's contact layer.** `--shadow-overlay` composes a
  tight contact layer (`--lo-shadow-contact`, derived from the palette's `scrim`
  role) with the palette ambient, so there is real darkening AT the edge and the
  panel reads on every theme. A `0 0 0 1px` ring is not a substitute: zero blur
  makes it a border drawn with a shadow.
- **The finish does not change the panel's material.** Keep the existing
  [Window glass](#window-glass-translucency-off-by-default-opt-in-where-supported)
  coverage, contrast preferences and opacity exceptions. Menus, popovers,
  anchored composer pickers, tooltips and select lists that use glass
  stay translucent with a 12px backdrop blur (#1706); the finish must not add
  an opaque plate. Their contact layer is the same `scrim` contact pulled 50%
  toward black - darker and a little stronger, never stepped toward `ink`.
  On a dark palette ink is near-white, and an
  ink-mixed "shadow" is a light rim: the lighter-than-surface outline the operator
  reported, drawn with a shadow instead of a border. `contrast-contract.mjs`
  measures the contact as painted (blurred coverage at the edge, both desktop
  extremes) and fails if it is ever lighter than the column beneath it or worse
  than the edge this composition shipped with.
- **Elevation must survive focus.** No box-shadow reset may reach a floating
  panel: Radix focuses a menu's content on a pointer open, and the global focus
  rule's `box-shadow: none !important` used to strip the panel's only
  separation. Focus is an `outline`, never a box-shadow, so the reset excludes
  `[data-lo-floating]` and the guard holds it there.
- **On dark palettes the ground step separates and the shadow supports.** A dark
  shadow on a dark ground adds a few levels at the edge; the `elevated` step is
  what the eye reads. Do not "fix" a dark panel with a ring - a nested panel
  (submenu over menu, select inside a dialog) is a case to look at in a rendered
  frame, not a reason for a stroke.
- **The one sanctioned stroke is forced-colors mode.** `@media (forced-colors:
  active)` drops every box-shadow, so there a floating panel draws a 1px
  `CanvasText` border; without it it would have no edge at all. It is
  implemented once in `styles/index.css`, and the guard allows exactly that rule.
- **Group dividers are insets, not rules that touch the panel's edge.** An
  internal separator sits inside the panel's padding, aligned with the item
  labels (`mx-2` against `p-1` + `px-2` in the menu and select primitives), and
  is `divider-inset` - the hairline mixed halfway toward the panel's `elevated`
  ground - so the rule inside never out-draws the panel's own edge. A full-bleed
  rule that reaches the panel's rounded corner rebuilds the box the border used
  to draw.
- **Nested elements may not reintroduce it.** A floating panel's action is the
  `tonal` button - a borderless neutral fill one ground step off the panel
  (`sunken`, hover `surface`, pressed `hairline`, `ink` label) - and quieter
  ones are `ghost`. `primary` only where the panel's action is the screen's
  commit; a bordered `secondary` on an `elevated` panel is a box inside a box.
  Dialog footers take `tonal` through the shared `SecondaryButton`. Chips,
  badges and avatars inside a floating panel are in-flow content and keep their
  own treatment (a badge's hairline is the badge's, not the panel's).

**First migration pass (planned, not yet applied):** Team picker, Device
picker and sidebar View options. Keep each panel on its shared primitive and
preserve the existing interaction and state semantics.

**Rendered evidence for each migration:** Capture before/after in dark and
light themes, with Window glass on and off where supported. Repeat at compact
width and with high contrast, including forced colors where supported. Verify
there is no perimeter (except the forced-colors stroke), no clipping, and that
text and state indicators clear their contrast floors on the actual ground.
Use the keyboard to open, move, select and dismiss the panel; verify focus
returns to the trigger on keyboard dismissal. Where the panel has checked
items, capture a frame where focus or the active row differs from the checked
value: both must read independently. The shadow must survive focus outside
forced colors.

**One recorded exception to "a shadow is for things that leave the flow": the
credential chip** (`.lo-chip-surface`, `styles/index.css`; operator, 2026-11-27).
The chip is in-flow, yet it carries a single low contact shadow (`0 1px 2px` in
`--lo-shadow-contact`, the same scrim-derived colour `shadow-overlay`'s contact layer
is built from, nothing new; in a dark scheme the same one layer in the scrim at 70%,
because the contact colour is 1.09:1 off a dark bubble and does not read there) and a
half-strength copy of the composer's sheen. Its fill steps the way the composer's does:
lighter than its ground in dark (`ink` 6% over `elevated`), `sunken` in light. The rule
exists because an in-flow card can take the next ground instead; a chip painted ON a
run of text has neither a free ground to step to nor an edge (the operator removed
it, and a border would also shift the box the composer measures it against), so the
shadow is the smallest thing that lifts it off the line. The exception is this
chip's only: it is not a precedent for cards, badges or other chips, and it never
becomes an ambient halo. The not-stored register stays flat (no sheen, no shadow),
which is one of the two non-colour channels that separate it from a live chip
(the other is the triangle glyph). Forced colours drops the sheen and the shadow and
draws an outline in their place.
`scripts/credential-chip-surface.test.mjs` holds the ink floors on the sheen (read from
the stylesheet) and the fill's step off each ground in all 59 palettes; the key glyph is
an icon and is held to the 3:1 non-text floor on the raised dark fill (4 palettes fall
under 4.5:1 there).

### The four inks

`ink` (primary) → `ink-muted` (secondary) → `ink-dim` (captions, metadata,
placeholders) → `ink-disabled`.

| Role | Register | Standard floor | This system's floor |
|---|---|---|---|
| `ink` | body, names, headings | 4.5:1 (AA) | **7:1 on all eight grounds; 8:1 on `canvas`** |
| `ink-muted` | secondary: descriptions, 13px rows, chip labels | 4.5:1 | **5.5:1** |
| `ink-dim` | captions, metadata, placeholders, keycaps, 11–13px | 4.5:1 | **5.0:1** |
| `ink-disabled` | disabled controls | exempt (SC 1.4.3) | no floor — **capped at 0.8 × `ink-dim`** |

The **eight measured grounds** are the four elevation steps plus the four that
carry text as a *state* or a surface: `accent-wash` (selection/hover tint,
callouts, chips, find-match), `rowSelected` (the selected row in the chat sidebar),
`rowHover` (the row under the pointer), and `message-surface`
(the user message block's own fill). SC 1.4.3 asks
4.5:1 of every ink and nothing more, and the reason this system asks more is that
4.5:1 at 11px is not 4.5:1 at 14px: a contrast ratio is luminance-only and says
nothing about stroke weight, size, or the thin-hairline register metadata is
printed in. Every type step here is normal text except `text-display` (28px) —
`text-title` is 20px and not bold at the role level — so 4.5:1 is the only
applicable standard floor, and the floors above are the system's own.

`ink` takes an extra 1:1 on `canvas` because `canvas` is the transcript — the one
surface in this app read for hours at arm's length.

`ink-disabled` is the only role exempt from a contrast floor, because a disabled
control that meets 4.5:1 does not read as disabled. It is not unconstrained,
though: it is the one role bounded from **above**, at **0.8 × `ink-dim` on every
ground**. Making the inks lighter threatens the disabled state from below, so the
relation is asserted rather than assumed, and because both inks sit on the same
side of every ground it reduces to a fact about the two of them.

The three weights are also a hierarchy, so the floors alone are not enough — three
inks each at their floor can be the same colour. `ΔE00(ink-muted, ink-dim) ≥ 8`
(the same floor this doc uses for a comment against the code beside it, because a
live chip beside an inert reading has to beat it) and `ΔE00(ink, ink-muted) ≥ 2.0`
are asserted too.

### The structure ink that is not in the ladder

`tokenCommand` is the fifth required ink and it is deliberately outside the
ladder above: it never carries prose. It is the composer's syntax highlight —
the slash word the app is about to RUN, the desktop twin of the TUI's
`$lo-signal` — so its job is to be distinct from the three inks it is read
against IN ONE LINE (`ink` for the instruction, `accent` for a live turn,
`success` for a roster name) rather than to sit at a step in a hierarchy. Floors
are per-palette and measured on the grounds the role is painted on: at least
4.5:1 on `surface` and `elevated` (the composer and its popup) and on
`messageSurface` (the sent turn, below), and at least **ΔE00 8 from `ink`,
`accent` and `success`**. `obsidian` is the one pinned exception — its `info` IS its `ink`, so
there the run is separated by the painted weight step alone.

Beside the ink, the run carries that weight step (`slash-run-bold`, a 0.5px
text stroke — one constant width at every raster, not a per-display band). It is
a STROKE and not a `font-weight` for a layout reason: the
mirror paints every glyph while the textarea's own text is transparent, so the
two layers have to wrap at the same character, and a real weight change moves
the advances — which wrapped the mirror earlier than the textarea and hid the
tail of the user's draft behind the mirror's own overflow (measured: 65 of 78
typed characters). Add a run ink here and give it the same treatment.

The same role also inks a `$skill` token in a sent turn: `.lo-skill-token` in
`markdown.css` paints it in `tokenCommand`, so it is the same colour role the
composer showed and the sealed row shows. The weight is the same step but NOT
the same mechanism: the composer and the sealed row use the 0.5px
`slash-run-bold` stroke because their mirror must not move an advance, while the
transcript uses a real `font-weight: 600` (measured +3.5px on the one-line
bubble). A real weight is right here because there is no mirror to keep aligned
and `.lo-markdown strong` is also 600, so a token and bold prose share one
weight. It is this role and not `accent` (budgeted at about three per screen,
and a message can hold several tokens) or `accentAlt` (barred from links and
syntax tokens, § The second accent), and a new role would cost every palette a
value. Because the bubble's fill is `messageSurface`, that ground is asserted for
the role too. In `obsidian` `tokenCommand` equals `ink`, so there a `$skill` and
`**bold**` are pixel-identical and the weight is the only separation from plain
prose; that is the accepted trade-off of the monochrome palette.

### The two lines — the distinction people get wrong

- **`hairline`** is decorative: section rules, table separators, list dividers.
  It carries no information and has no floor.
- **`border-control`** is structural: the sole visual boundary of an input,
  select, checkbox, or outlined button. Floor 3:1 on all four grounds.

Most palettes ship one border colour and use it for both jobs. That is how the
old light theme ended up bounding every input in the app at **1.25:1** — the
control's only edge, effectively invisible. If you are adding a boundary, ask
whether removing it entirely would lose information. If yes, it is structural
and must clear 3:1. If no, delete it rather than reaching for `hairline`.

**The panel rail is chrome (#872, #896).** The 44px column at the window's right
edge holds the right-slot doors - the four panel triggers since #872, and the asks
drawer's door since #896 - and it stands on the sidebar's rung: `surface`.
Its leading edge carries the same 1px `hairline` seam as the sidebar's inner
edge (`panel-edge.tsx`, § 2's panel section) and the tone step under it, except
in the [Shared inset chat workspace](#shared-inset-chat-workspace), where the
rail has no seam. The seam was added on 2026-10-30 because the step alone did
not read in light themes. The measurements below explain why. The
ladder asserts these pairs at the 2.0 field floor, and
`REGION_SEPARATION_FLOOR` (4.0) in `scripts/contrast-contract.mjs` is the
stronger bar it sets for two full-height planes with no line between them.
Against the conversation's `canvas` with no pane the step measures ΔE00 2.05 at
the fleet's tightest (`sage`) to 6.76 (`radient`), median 2.94 (2.77
`localOperatorDark`, 2.32 `localOperatorLight`); against the slot's `elevated`
with a pane open 2.02 (`arcade`) to 6.62 (`gruvboxLight`), median 2.58 (3.29
dark, 2.50 light). Where a pane draws its own `surface` plane flush to the rail,
the two chrome planes meet with no step by design: the canvas Files list
scroller, the browser approvals dock, the canvas markdown viewer's root (via the
`display: contents` tab panel) and the html/pdf preview iframe grounds are all
`bg-surface`. `scripts/pane-slot-ground.test.mjs` pins the rail's root to its
ground with no border, divide or shadow utility on it - the seam is a child
element, so a rule cannot come back as a second way of drawing the edge. The lit
item is the sidebar's selected-row pair, `rowSelected`
ground and `accent` ink, plus a 2px `accent` bar flush with the rail's leading
edge; the bar is there because an icon-only item has no weight to change (the
sidebar's non-colour channel is `font-medium`), so it is the one mark that
survives a theme whose `rowSelected` sits close to `surface`. No new role:
`check-themes` carries the pairs as the `panel rail ...` rows of
`scripts/contrast-contract.mjs`.

### Composer: the Nested dock

The composer is a dock at the foot of the chat, outside the transcript scroller,
not a floating surface. Its context shelf and inset writing field are parts of
one dock, not stacked cards. Menus, dropdowns and preview dialogs opened from
it are separate surfaces and follow the floating-surface rules.

- **Status above, writing below.** Keep the goal, loop and activity above the
  dock, in that order when present. Make waiting questions and run progress
  easy to scan without turning status into cards. The shelf shows the workspace
  or working directory and relevant session readings; the multiline editor is
  the main surface. Keep draft actions (including attach), selection controls
  and Send in the editor. In tight layouts, abbreviate optional readings first;
  keep the writing area and essential actions usable, and the full directory
  available from its control.
- **Keep staged files with the draft.** Show staged attachments inside the
  editor, in a bounded list. Open full media previews in a dialog outside that
  scroll region so they are not clipped; allow keyboard dismissal and return
  focus to the preview trigger.
- **Separate by tone, not a perimeter.** Use the theme's neutral or warm
  surface roles for the shelf and writing well; preserve the nested spacing
  and radii in [Space, radii, motion](#5-space-radii-motion). Do not draw a
  resting border or add a frame stroke or fill on typing focus. Use the visible
  caret in ordinary themes, focus-visible outlines on controls and a local
  field outline in forced colours. In the [Shared inset](#shared-inset-chat-workspace),
  keep the same geometry with less frost and specular highlight. That matte finish is
  not a change to [Window glass](#window-glass-translucency-off-by-default-opt-in-where-supported)
  coverage or permission to add opaque backing over glass.
- **Keep the reader's place.** Anchor the dock through drafting and sending.
  Follow the transcript's existing scroll policy: an optimistic echo may
  follow the latest turn if the reader was already following; its receipt must
  not snap a reader back a second time. Keep the no-echo fallback and the
  explicit Jump to latest action. Conditional transcript fades belong to the
  scroller and never cover the dock, its controls or focus.

Implementation: [Chat page](../src/renderer/src/features/chat/components/chat-page.tsx)
for transcript, status and dock placement, shared
[`MessageInput`](../src/renderer/src/shared/components/composer/message-input.tsx)
for the shelf, editor and action row, and
[`.composer-dock` styles](../src/renderer/src/styles/index.css) for the material.
Use [Composer placement](../src/renderer/src/features/chat/components/composer-placement.stories.tsx)
for status, compact layout and glass, and
[Attachments preview](../src/renderer/src/features/chat/components/attachments-preview.stories.tsx)
for staging, dismissal and focus return.

### Shared inset for primary pages

**One inner frame, not an inset window.** Use
[`WorkspaceFrame`](../src/renderer/src/shared/components/common/workspace-frame.tsx)
at the route body boundary; see `.workspace-frame` in the
[shared stylesheet](../src/renderer/src/styles/index.css). The ordinary frame
has 8px paired logical inline gutters, an 8px bottom gutter and 10px corners,
without a border, `PanelEdge`, shadow or second backing. App navigation stays
full-height; it and the native controls, drag surfaces, outer workspace header,
and Fleet Asks sit outside the inset. The gutter replaces a shell seam where it
separates the two grounds, not on a legacy flush join. It continues shell
`surface` (at the sidebar's glass alpha when covered) in the exposed gutters
and corners only. Bare native material there reads as an outline; filling
behind the body instead would double its glass. The rails must read on their
own grounds even with no inspector open.

**Share the boundary, not the layout.** The outlet holds the same frame through
loading, empty, error and content. Ordinary routes spend the platform's
clearance before the frame. Where present, that band is painted in the
gutter's own role and colour (the shell/tab `surface`, at the sidebar's glass
alpha when covered) — never left as bare window material — so the inset reads
the same at the top as at the other edges. Leave the unused integrated band
draggable; ordinary routes do not gain Chat's outer workspace header or Right
Canvas pill tabs. Settings
(including subsection links) and Agents (including saved-agent detail)
explicitly use a full-height split variant:
the secondary navigation sidebar runs full height from y0 to the bottom on
`surface`, while the content pane sits beside it inside `<WorkspaceFrame
variant="full-height">` with even 8px gutters on all four sides (top, bottom,
left, right) and 10px rounded corners. Both columns clear the transparent lane
or trailing caption band once inside their painted column, above the scroller
(the inset content column subtracts the 8px top gutter already paid), so
neither controls nor scrolled rows can sit under the drag target. Fullscreen
uses the normal smaller clearance inside the same grounds. For scrollable
inner areas, put `[data-lo-pane-edge-cues]` on the scroller, not the frame:
the shared 24px cues appear only where content can continue past an edge and
clear at that edge's endpoint. Use `="bottom"` if a sticky top section header
would be dimmed. Keep fixed controls outside the mask; the shared CSS opts
out for marked sticky footers and Ask actions. Route-local actions, independent
list/detail scrolling, sticky bands, narrow layout replacements and focus
return stay with the page. Don't nest frames or turn layout columns into a
card grid. Keep real content cards (such as project items), semantic boundaries
and visible focus where they serve the task.

**Show the work, not a second route label.** A redundant page identity can be
an `sr-only` h1 rather than an icon, display heading and introduction above the
controls. Keep selected item names, meaningful headings, setup or safety text,
empty/error messages and the actual controls. A conversation title you can read
and rename on supported layouts is context, not a duplicate route heading.
If there is no toolbar, don't leave an empty title row.

**Borderless inset primary pages.** Primary routes (Notifications, Library,
Projects, Schedules, Agent Hub, Mesh, Team Bridge) paint on one seamless
`bg-canvas` ground inside `<WorkspaceFrame>`. Do not introduce box-in-box stacks,
permanent route-local left filter rails, empty placeholder right docks, or
arbitrary horizontal divider walls between toolbars and scrolling content.
Separate the top control band from scrolling content with spacing and
scroll-driven `[data-lo-pane-edge-cues]` fades rather than a `border-b` rule.
Route-local toolbar controls, filters, and secondary actions default to quiet
borderless `ghost` or `tonal` buttons rather than bordered `secondary` plates,
reserving `primary` for the single main action and `bg-row-selected` / ink steps
for active filter state. Notifications ships this pattern on `main`
([Notifications design spec](./design/notifications.md)); Library's rail/dock
retirement is an incoming target contract
([Library design spec](./design/library.md)).

**Editorial cards and content-first previews (target design contract, incoming
for Library).** Media and artifact galleries target content-first cards with
content-aware aspect ratios rather than uniform placeholder icon tiles: portrait
(`4:5`) for documents, Markdown, PDF, code, and plain text; landscape (`16:9`)
for spreadsheets, presentations, HTML, and video; clamped natural aspect
(`0.65..1.8`) headerless full-bleed for images; and compact (`16:7`) tactile
waveform cards for audio. Do not stack metadata walls underneath grid cards —
tuck full metadata, descriptions, tags, file paths, and provenance into compact
list rows and collapsible info drawers. Single-line card headers reveal floating
hover actions via a logical right-edge CSS gradient fade mask (flipped in RTL)
so action buttons never shift or jump card titles.

**Blended Markdown WYSIWYG surfaces (target design contract, incoming).** Shared
rich-text Markdown editing across Library Detail, docked Right Canvas, and
Settings System Prompt builds on the shipped `inRightCanvas` / gated
`data-glass-plane` / `data-undo-scope` / logical table padding pins and targets
one seamless surface (`surface="transparent"` when blended into an inset canvas
or docked pane, `surface="canvas"` standalone) with zero `bg-canvas`-in-`bg-sunken`
double boxes and strictly one scroller. Target geometry makes inline gutters
part of the clickable writing surface (`padding-inline: max(24px, calc((100% -
720px) / 2))` in reading measure), pinning the scrollbar to the far trailing
edge while clicks in either margin focus the document. Target chrome stays
quiet: a slim borderless inline toolbar with a ghost text-style trigger, one
unified borderless floating `SelectionBubbleToolbar` (`data-lo-floating` +
`shadow-overlay`) combining formatting and AI/action tools, and a `/`
`SlashCommandMenu`. Target prose adopts a distinct 6-level heading scale, dotted
muted editing links, vertical-borderless horizontal-hairline tables (preserving
logical `pe-4` / `:last-child:pe-0`), hairline start-border blockquotes, and
glass-safe translucent ink washes for inline code and code blocks. See
[WYSIWYG editor design spec](./design/wysiwyg-editor.md).

**Share geometry, not an alpha layer.** Off stays solid. Sidebars only keeps
its sidebar coverage and solid page/pane grounds. Full app keeps the existing
page/pane coverage. Ordinary pages use the frame's `canvas-backing`; full-height
split routes (Settings, Agents) paint the full-height sidebar with
`page-sidebar` and the evenly padded content `WorkspaceFrame` itself with
`canvas-content` so there is strictly one alpha-owning canvas layer. On `main`,
Library currently uses `data-glass-split` for its nested left filter rail and
detail dock inside the ordinary outlet frame; the incoming Library redesign
targets `data-glass-region="canvas"` across its full-width blended inset and
conditional `data-glass-split` only while a docked detail pane is mounted beside
the gallery. No new paint behind those regions and no opaque sticky band as a
fix for double alpha.

**Placement.** Agent Hub, Schedules, Projects, Library, Notifications, enabled
Mesh and Team Bridge use the outlet frame, including full-page details.
Settings and Agents mount `<WorkspaceFrame variant="full-height">` around their
content column beside their full-height secondary sidebar (and wrap their
pending/error states in the same full-height frame). Team Bridge keeps the same
left-column portal and early Back; the conversation/thread replacement stays
inside the right-hand frame.
Chat mounts its body after its outer 40px workspace header (`[data-workspace-header]`)
and keeps `canvas-content` as the only body paint; its loading and route-error
arms use the same boundary. The
native Browser route mounts its body after its outer `surface` tab/address
chrome (`[data-browser-route-chrome]`) and clips the live `WebContentsView`
directly via Electron's `WebContentsView.setBorderRadius` (matching
`--workspace-frame-radius`, replacing the retired `0.3r` DOM padding moat).
The embedded Side Canvas Browser stays inside Chat's `<WorkspaceFrame>` (both
docked and in narrow overlays) without adopting the route frame, and shares
native `setBorderRadius` clipping whenever enclosed by `[data-workspace-frame]`;
because Electron's `setBorderRadius` applies a single scalar radius across all
four corners, `[data-tour-tag="browser-content"]` mirrors
`rounded-(--workspace-frame-radius)` + `overflow-clip` so `<BrowserLiveComposite>`
and own-state DOM pages match the live native view without corner popping.

**Evidence.** Switch routes in one window at standard and narrow sizes, including
direct details, Back, enabled/disabled destinations and first versus settled
frames. Read the frame and chrome rects, gutters, radius, scroll extents, sticky
band paint and focus. Exercise light/dark, RTL, fullscreen, and Off / Sidebars
only / Full app. Renderer geometry and screenshots are not native hit testing:
measure Browser resize, clicks, overlays, and route-exit hide (and Console's grid
and crop after its Chat host moves) in the actual app.

Use the [workspace-frame source checks](../scripts/workspace-frame.test.mjs)
for route ownership and the Browser adapter boundary. When changing a frame,
capture both pending and settled states; an unchanged frame rectangle does not
prove text or a portal is painted inside it. Keep candidate-specific captures
and release readiness on the PR, not in this contract.

### Edge-to-edge rails and legacy flush panels

A full-height panel is a region that owns a ground at the window's edge — the app
sidebar, the rail, the right pane slot. It is not a card, an input, a menu or a
popover. These rules apply to genuine edge-to-edge chrome and legacy flush surfaces. A
route-local column inside the [Shared inset](#shared-inset-for-primary-pages)
never draws `PanelEdge`. Only the explicit full-height split variant spends
native clearance inside its panes rather than above the frame.

- **At a legacy flush join, draw at most one seam and no border.** The tone step is
  the panel's ground against its neighbour's; the seam is one 1px `hairline` at
  75% along the edge the two share, painted by `panel-edge.tsx`. The tone step
  alone is not enough between two full-height planes: `canvas` to `surface`
  measures ΔE00 2.32 in `localOperatorLight` and 2.77 in `localOperatorDark`, a
  ladder step sized for a small field. The seam is the app's decorative line at
  three quarters strength — quieter than a section rule, and a real edge where
  there was none. It is a positioned 1px element, not a `border`, because a
  border takes a pixel from the panel and a panel is a scroll container; it is
  full height (mounted on the full-height box that paints the ground, never on a
  `panel-top-pad` content box, whose child would start at the pad) and paints
  above sticky rows, so it cannot repeat the mid-height seam that made the old
  border look broken. `border-control` is still the edge of a control, never of
  a panel. Two marks are allowed to paint over it, because they are state rather
  than decoration: the resize handle's 2px hover/drag line and the lit rail
  item's 2px `accent` bar. The seam is asserted in § 3 and measured at ΔE00 2.92
  or better from its own ground (`elevated`) and 2.29 or better from the plane it
  faces (`gruvbox`'s rail against an open pane), across all fifty-nine palettes.
  That assertion is an opaque-theme guarantee: under window glass the ground is
  a translucent `surface` composited over the desktop, which the opaque-hex
  contract does not measure.
  - **Where it is drawn:** at flush joins, the shell's sidebar column and rail
    host use their inner edge, and legacy right-slot panes use the edge they
    share with the conversation. Where the Shared inset separates the route
    from a shell rail, the gutter replaces that shell seam. Route-local panels
    keep alignment and the tone step rather than drawing a decorative line.
  - **The seam is placed logically.** `start-0`/`end-0` keep it on the side
    facing the content in RTL; the class is pinned in
    `scripts/pane-slot-ground.test.mjs`, but no rendered RTL frame was taken in
    this change.
- **Edge-to-edge rails paint through the title-bar strip.** The app sidebar,
  shell panel rail and full-height secondary rails start at y0 and keep their
  own ground behind the native controls' band. Clear the first row inside the
  grounded column, not by offsetting the rail. Keep that clearance outside
  the scroller so rows clip and fade below the chrome. Use
  `--panel-top-pad` — the shell publishes `var(--chrome-strip-h)` on the
  content column for every route. Use that shared clearance rather than
  computing a route-specific titlebar inset.
  - The mechanism is two utilities in `styles/index.css`, defined once:
    `panel-flush` on a route root that owns the whole window height (it cancels
    the shell's ordinary-content pad) and `panel-top-pad` on a full-height
    panel column (it pushes the column's first row below the strip while the
    panel's ground keeps y0). The shell pads primary page bodies once on
    `<main>`; their nested columns use neither utility.
  - In integrated chrome, the shell's title-bar overlay supplies drag surface,
    not a second painted header. Keep the rail's ground continuous underneath;
    route-owned controls and gutters paint their own surfaces.
  - **A scroll region must clip at the panel's content edge, so its pad sits
    outside the scroller.** A scroll container's own `padding-top` clips at
    its padding box, which lets scrolled text paint through the strip; the
    panel pads, the scroller begins at y32, and the existing top fade
    (`data-lo-sidebar-edge-cues`) stays on the scroller. When the panel's
    ROOT is the scroller, `panel-scroll` states the same contract
    as a margin plus the matching height.
  - The element that wears `panel-top-pad` is the element that paints the
    panel's ground. A padded wrapper that owns no ground is the inset band this
    rule exists to forbid, not a clearance: the padding is invisible only when
    it sits inside the surface it belongs to. A content column nested inside a
    grounded, `panel-flush` ancestor needs no ground of its own — and must not
    take one, which would put a second tone step inside a single panel.
- **Chrome controls are borderless too.** A grouped segmented control (for example the Library grid/list toggle) may keep one shared `border-control` boundary around the group; the edge belongs to the group affordance, not to each button. Search, sort and filter chrome takes the `elevated` ground on a `surface` panel and the shared accent focus ring; no resting stroke. Reserve `border-control` for a form field or an actual boundary a ground cannot express, never as decoration on a toolbar control.
- **A scrolling rail must clear its top edge.** Keep title-bar clearance
  outside the scroller and use a scroll-driven top cue so rows dissolve under
  that edge after scrolling, never dimming the first row at the top endpoint.
  The app sidebar uses `[data-lo-sidebar-edge-cues]`; full-height Settings and
  Agents secondary lists use `[data-lo-pane-edge-cues]`.
  The shared stylesheet supplies a bottom cue as well where the scroller uses
  that rule. The top clearance of a rail is distinct from the paired inner
  cues of a primary workspace.
- **A panel footer/composer sits outside the scroller.** The scroll container
  ends above it; content never paints underneath it.
- **Narrow windows replace, they do not overlay.** A detail rail that cannot
  fit beside the content at its minimum width becomes the full-width route view;
  the list steps aside. A panel never floats over another panel's content. The one
  exception is the transient Ask drawer below its dock breakpoint: replacing the
  transcript there would take the question's context away with it, so the drawer
  is a right-anchored sheet over the chat row - scrim over the row only, an
  opaque `elevated` ground, the covered content `inert` while it is up, and the
  sidebar still reachable - and it is the case the one drawer
  shadow is for.

Library currently mounts its route-local filter rail and asset dock inside one
Shared inset, with local scroll and narrow detail replacement, not at the window
edge; the incoming [Library target spec](./design/library.md) retires the left
filter rail into a compact top toolbar popover and hides the right dock until an
asset is selected.
`scripts/lane-leading.test.mjs` keeps the edge-to-edge clearance and the inset
split rules distinct; `scripts/panel-top-inset.test.mjs` forbids private
clearance calculations, and `scripts/workspace-frame.test.mjs` checks the
route inventory and body boundary.

### Shared inset chat workspace

- **One inner frame, minimal top chrome.** Keep the chat shell's native chrome
  edge-to-edge above `.workspace-frame` (8px side and bottom gutters, 10px
  corner radius, no outlining border, `PanelEdge` seams, extra card/backing or
  shell shadow). Chat uses a single borderless 40px outer
  [`[data-workspace-header]`](../src/renderer/src/features/chat/components/chat-header.tsx)
  band holding only the conversation identity (avatar/title/inline rename),
  overflow menu, Overview toggle, and Right Canvas toggle — with zero heavy top
  workspace tab strip and zero right icon panel rail (both retired in v0.70.0).
  Open horizontal space in `[data-workspace-header]` carries
  `data-titlebar-drag` while interactive clusters opt out via
  `data-titlebar-no-drag`, respecting physical OS caption exclusions in LTR and
  RTL. Workspace chrome buttons rest transparent and borderless (`ghost`), with
  visible `:focus-visible` outlines and preserved hit areas. Use the shell's
  shared clearance once, never `panel-top-pad` again inside the frame.
- **Outer-bar pill tabs for docked Right Canvas.** When Right Canvas is docked
  beside Chat inside the shared inset, it blends onto `bg-canvas` (solid) or
  `data-glass-region="pane"` (glass) and promotes its tab strip into the outer
  40px `[data-workspace-header-canvas-tabs]` slot directly above the canvas
  column ([`RightCanvasTabStrip`](../src/renderer/src/features/chat/components/canvas/right-canvas-tab-strip.tsx)
  with `surface="header"`). Tabs render as floating pills separated from close
  by a flexible window-drag spacer; inactive pills rest clear and the active
  pill shares the Browser route's ink step off `surface` (a translucent ink
  veil on glass), without a bottom rail or accent underline. When narrow,
  Right Canvas opens as a solid `bg-elevated` overlay sheet. Its inline pills
  (`surface="overlay"`) step toward ink from `elevated` instead. Native
  Browser owns its separate outer tab/address chrome (`[data-browser-route-chrome]`)
  and native rounded `WebContentsView` clipping.
- **Centered conversation inset, left checkpoint ticks, and far-right scrollbar.**
  `<CanonicalTranscript>` always spans 100% of the chat inset width so the
  transcript and Nested dock stay dead-center (`centerDeltaPx = 0`) regardless
  of whether the floating top-right Overview card is open, and the scrollbar
  always sits flush at the far inline-end edge of the inset. Subtle turn
  navigation ticks live on the inline-start edge (`start-3` / `12px`, left in
  LTR, right in RTL) via
  [`CheckpointRail`](../src/renderer/src/features/chat/canonical/checkpoint-rail.tsx):
  user turns only (zero background turn naming), 6px dots on a fixed 11px
  pitch with the full 24px-wide row hittable. Unloaded dots are smaller, the
  preview dot grows to 8px and the reading position keeps the strongest ink.
  The inward-opening 288px preview (`side="right"` in LTR, `side="left"` in
  RTL) separates passive quote chips from the two-line prompt, shows up to
  three lines of a verified closing answer when resident, and aligns turn and
  local date/time below. The rail hides below a 900px chat column.
  Leave 24px above the first message inside the inset. On a local follow-up,
  keep roughly a quarter of the viewport for context and let the new prompt,
  answer and activity line fill the rest. A short answer stays in place; a
  long one follows the native tail without carrying a blank page below it.
  Top and bottom scroll fades appear only while more
  content can scroll past that edge, clear at endpoints, and never cover the
  composer or controls.
- **Floating top-right Overview card.**
  [`OverviewCard`](../src/renderer/src/features/chat/components/overview/overview-card.tsx)
  is always floating (`264px` wide at `end-3.5` = `14px`, leaving a `6px` gap
  before the `8px` far-right scrollbar — never an in-flow sibling flex column)
  across three responsive tiers on `chatColumnRef` with `12px` hysteresis
  ([`overview-card-layout.ts`](../src/renderer/src/features/chat/components/overview/overview-card-layout.ts)):
  - `gutter` (`>= 1390px`, exit `< 1378px`): full `810px` centered measure
    clears the floating card naturally by `>= 12px`; card renders on `bg-surface`
    (`data-glass-panel="subtle"` on glass), zero border, zero shadow.
  - `balanced` (`1180..1389px`, exit `< 1168px`, re-enter `>= 1192px`): same
    floating `264px` surface while `--lo-chat-measure` narrows symmetrically
    (`600..809px`) so transcript and composer stay dead-center (`centerDeltaPx = 0`)
    with `12px` clearance before the card.
  - `overlay` (`< 1180px`, exit `>= 1192px`): yielded by default until peeked as
    a floating `data-lo-floating` `bg-elevated shadow-overlay` sheet (zero border).
  Overview ephemerally yields (hides without mutating persisted open/minimized
  preferences) whenever narrow (`overlay`), when Right Canvas opens in overlay
  mode, or on an empty New Chat splash, restoring automatically once space
  returns. Internal chrome stays muted (`ghost`/`tonal` controls only, never
  bordered `secondary`/`outline`): collapsible section headers omit leading
  chevrons and reveal a right-edge `ChevronRight` on hover/focus (or while open,
  with a 450ms close linger); subagent and PR rows stay single-line (`h-7`) with
  floating `HoverCard` detail popovers (subagent elapsed clocks tick only while
  hovered); secondary system sections (`monitors`, `wakes`, `mcp`) start
  collapsed by default, active work sections auto-expand only when active count
  is greater than zero, and `todos` is disabled by default in sparse overrides.
- **Calm muted sidebar and chrome contrast hierarchy.** Navigation icons
  ([`SidebarNavigation`](../src/renderer/src/shared/components/navigation/sidebar-navigation.tsx))
  rest neutral in `text-ink-dim`, stepping to `text-ink-muted` on hover and
  `text-ink` only when active; conversation rows and Teams/Agents launchers
  ([`ChatSidebar`](../src/renderer/src/features/chat/components/chat-sidebar.tsx))
  rest in `text-ink-muted` with no resting card, pill, or fill and step to
  `text-ink` on hover. Teams and Agents share
  [`SidebarSectionHeading`](../src/renderer/src/features/chat/components/sidebar-section-heading.tsx)
  with Today, Running, and conversation groups in quiet sentence case
  (`font-normal text-ink-dim text-meta`, no uppercase tracking). Hover and
  keyboard focus reveal row context triggers over a full-width row mask without
  shifting labels or changing row height. The active conversation carries one
  persistent `row-selected`-family fill with an independent `:focus-visible`
  outline, never stacked layers, a border, or an accent rail.
- **Keep the transcript edges honest and the dock matte.** Fade each transcript
  edge only while more content can scroll past that edge. Empty or short
  transcripts have no fade, the adjacent edge clears at its endpoint, and
  composer, focused content and controls stay clear of the mask. Apply the
  [Nested dock's matte treatment](#composer-the-nested-dock) without changing
  dock geometry or the coverage of **Off**, **Sidebars only** or **Full app**.

#### Shared inset evidence

Compare rendered standard, narrow and RTL layouts: measure heading insets,
`centerDeltaPx = 0` transcript/composer alignment across Overview tiers, far-right
scrollbar placement, and titlebar control hit geometry. Use the
[renderer driver](agent-driver.md) for frames and geometry,
[`scripts/window-glass-cdp.test.mjs`](../scripts/window-glass-cdp.test.mjs) for
coverage geometry, [`scripts/right-canvas-tabs.test.mjs`](../scripts/right-canvas-tabs.test.mjs)
for docked outer-bar pills and blended pane grounds,
[`scripts/overview-card-layout.test.mjs`](../scripts/overview-card-layout.test.mjs)
for Overview tiers and space-yield,
[`scripts/checkpoint-rail.test.mjs`](../scripts/checkpoint-rail.test.mjs) for
inline-start user ticks, and
[`scripts/chat-sidebar-sections.test.mjs`](../scripts/chat-sidebar-sections.test.mjs)
for sidebar structure. A hidden Electron capture proves renderer behavior, not
native pointer delivery or dragging: check clicks and empty-space drag in the
actual OS titlebar before claiming native coverage.

### Accent

One accent is spent about **three times per screen**. Primary action, active
state, focus ring.

If a screen needs the accent a fourth time, something on it is not as important
as it thinks.

That budget belongs to the **primary** accent, and it is exactly why the second
hue below is allowed to exist: a decorative hue that no screen budget governs is
a hue that gets spent everywhere.

### The second accent

`accent-alt` / `accent-alt-wash` are the theme's decorative PAIR: **identity and
category, never a state**. They exist because most themes name two colours and
the app could not show the second one anywhere — the theme picker's miniature
drew one accent, and mermaid's categorical fills started on the semantic washes,
so a diagram's second category was painted `info`, the colour that everywhere
else means "here is a fact". That is the mistake this section's own
`success`/`info` paragraph below records, in one more place.

**Where the value comes from.** These palettes are ports of the TUI's token set,
which names three non-neutral hues per theme: `accent`, `signal` (which the port
mapped to `info`) and `label` — the "violet meta" hue — which the port had no
role for and dropped. `accent-alt` is that `label` token in 52 of the 59
palettes, so it is the scheme's own second colour rather than an invention: 24
clear every floor as received and 28 are moved onto them, on **lightness** where
the text floor binds and on **hue** where the value collides with the accent, a
semantic or `info`. The seven desktop-only palettes have no `label` and take a
rotation of their accent's own `L*` and `C*` instead. Each palette file carries
its own derivation and the measurement it was authored against.

**What may spend it** — four sites today: the theme picker's miniature (a
`bg-accent-alt` bar beside the accent fill, so a two-hue theme advertises both of
its colours), mermaid's categorical fills (`accent-alt-wash` at index 1 of the
wash cycle, ahead of the semantics), and the settled trace row's IDENTITY ink —
the `meta` category (`task`/`agent`/`hub`/`todo`/`send`/`ask`/`wake`) in the
trace's shared name column, drawn as text and as the glyph beside it. That site is
why the role carries a text floor on a STATE ground: a settled row's hover raises
the row to `elevated`, so the ink is painted there, and the role — seated at its
4.5:1 floor on `surface` — had no headroom for it. Ten palettes were re-seated on
their own hue's lightness (chroma rising with it only where the lift would
otherwise walk into `info`); the run's `Identity pairs:` line reports the tightest
pair the fleet holds after the move. And **avatar identity (C2, 2026-11-04)**:
Team Bridge's letter avatars and its workspace tile paint the initial in
`accent-alt` on `accent-alt-wash` - identity, which is exactly the role's
remit. That is text on the WASH, not on a solid `bg-accent-alt`, so the hard
rule below holds; the pair is the `team bridge person identity plate` row in
`CONTROLS` (4.53:1 worst, `ayuLight`). An agent's plate is the `accent` Bot
glyph on the SAME wash (`team bridge agent identity plate`), so kind reads from
the ink's hue and the glyph. The disc is borderless, so the wash is also its
extent: `team bridge identity plate wash` in `PERCEPTIBLE` holds it ΔE00 3.0 off
`canvas`, `surface`, `elevated` and `row-hover`. Eight palettes' washes were
lifted on `L*` alone to clear that (design round 1 on #1668: radient measured
1.78). `accent-wash` is not an identity plate: it sits within ΔE00 1.4–2.6 of a
ground on fifteen palettes and has too many other consumers to re-seat.

**What may not, and this list is the rule:** every selection and hover ground,
the focus ring and the caret, primary/ghost/outline buttons and chips, links, the
agent's question callout, checked controls, progress and proportion bars, the
liveness marks, charts, syntax tokens, the semantic triples and the brand mark.
**A selection is a state, and this app has exactly one state vocabulary** — a
reader looking at a highlighted row must never have to work out which accent
means "current". The selection ground is also the most fragile role in the tree
(ΔE00 0.77 against `elevated` in `obsidian`), so it must not become a function of
two hues' relationship.

**And one hard rule until `on-accent-alt` exists:** `bg-accent-alt` may not
become a text-bearing fill anywhere. Ink on a solid alt fill is an unmeasured
pair — no palette authors a value for it and no `CONTROLS` row asserts it — and
none of the sites above paints text on it (the avatar initial is on the wash).

**The floors** are in § 3: 4.5:1 as text on `canvas`, `surface` and `sunken`;
ΔE00 15 from `accent`; ΔE00 15 from `success`, `warning` and `danger`; ΔE00 8
from `info`, the reduced floor because `info` is the cool counterweight the port
mapped `signal` onto, so on the palettes whose second hue is in that family the
two are the same colour by construction rather than by defect; and C\* 15, so a
second accent cannot be bought as a second grey. The property those floors stand
in for is asserted by the values themselves: every derived `accent-alt` sits at
least 18.6° of hue away from its own accent, so no palette satisfies the 15 by
darkening.

### Semantic

`success`, `warning`, `danger`, `info`, each a triple of colour, `-wash` (the
faintest tint, for the ground of a callout) and `-border`.

All three parts are authored per theme rather than derived, because deriving
them is what lets MUI's `augmentColor` invent an Alert's appearance — once per
theme, differently.

Four semantics means four **separable** hues. `info` used to be the accent's
own triple in the two brand palettes, on the theory that a fourth semantic hue
is a hue nobody can name. A hue nobody can *distinguish* is the real defect,
and that is what it produced: `success` and `info` sat ΔE00 2.2 apart in the
light brand palette and 5.1 in the dark, whose washes were byte-identical. A
user asked to tell "it worked" from "here is a fact" by colour cannot do it
when the two colours are the same colour. The accent budget above governs how
often the accent is *spent*; it never meant a semantic could not exist. The
brand palettes now separate `success` from `info` by ΔE00 38.9 and 41.0, and
the weakest pair anywhere in the system is sage at 8.4.

---

## 3. The floors — enforced

`scripts/contrast-contract.mjs`, run by `pnpm check-themes`. Per palette:

| Assertion | Floor |
|---|---|
| dark `canvas` / dark `elevated` / light `canvas` / light `sunken` | L\* 9–15 / ≤ 22 / ≤ 94 / ≥ 80 |
| `canvas`→`surface` / `surface`→`elevated` / `canvas`→`sunken` | +2.5–5.0 / +2.5–6.0 / 1.5–6.0 `L*` |
| `ink` on each of the eight grounds | 7:1 |
| `ink` on `canvas` | 8:1 |
| `ink-muted`, `ink-dim` on each of the eight grounds | 5.5:1 / 5.0:1 |
| `ink-disabled` against `ink-dim`, on each of the eight grounds | ≤ 0.8 × |
| `accent` and each semantic colour as text on all six tone grounds | 4.5:1 |
| `accent-alt` as text on `canvas`, `surface` and `sunken` | 4.5:1 |
| `accent-alt` as text on a row's state ground (the trace row's hover ground, `elevated`) | 4.5:1 |
| `accent-alt` against `accent` | ΔE00 15 |
| `accent-alt` against `success`, `warning`, `danger` | ΔE00 15 |
| `accent-alt` against `info`, as the ledger's two CATEGORY inks | ΔE00 15, with five palettes pinned at 8.58–13.57 |
| `accent-alt` against `info`, at the role's decorative sites | ΔE00 8 |
| `info` against `accent`, the settled `read` ink against the liveness ink | ΔE00 8, with five palettes pinned at 0–5.87 |
| `accent-alt`'s chroma | C\* 15 |
| `accent-alt-wash` against `accent-wash` | ΔE00 2.0 |
| `accent-alt-wash`, the identity plate, against each of the four grounds | ΔE00 3.0 |
| `on-accent` on the accent fill | 4.5:1 |
| The alt wash chip: `accent-alt` on `accent-alt-wash`, with `accent-alt` as its edge | 4.5:1 ink, 3:1 edge |
| `border-control`, `accent` and each semantic `-border` on each of the four grounds | 3:1 |
| Any two grounds, mutually | 1.03:1 |
| Any adjacent ground pair | ΔE00 2.0 |
| The user message block's fill (`message-surface`) off the canvas it is drawn on | ΔE00 4.0, and a ≥ 2.5 `L*` step |
| `ink` / `ink-muted` / `ink-dim` on the user message block's fill | 7:1 / 5.5:1 / 5.0:1 |
| The media tile's fill (`media-surface`) off the canvas it is drawn on | ΔE00 4.0, and a ≥ 2.5 `L*` step |
| The palette/picker active row (`sunken`) against the dialog's `elevated` | ΔE00 3.0, and a ≥ 2 `L*` step |
| `accent-wash` against every ground it is painted on | ΔE00 2.0 |
| The keycap's ground (`sunken`) against every ground it can be painted on | ΔE00 2.0 (the two row roles are withdrawn from this pair: a backdrop-relative fill IS a rung of the ladder, and the cap carries no fill of its own any more) |
| `rowHover` and `rowSelected` against `surface` | ΔE00 2.0 each (the 4.0 band is withdrawn: with the hue and the cast held at the panel's own, it is reachable on 40 of 59 — see § 2) |
| `rowSelected`'s `L*` step off `surface`: the direction, at least `1.5 L*`, and at most `5 L*` | 1.5–5.0 `L*` |
| The edge-to-edge panel seam, where drawn: `hairline` at 75% composited on its panel, against that ground and against the plane it faces | ΔE00 2.0 both sides |
| `rowHover`'s `L*` step off `surface`: the direction, and at least `1.5 L*` | 1.5 `L*` |
| `rowHover`'s share of `rowSelected`'s step | at least 50% (the shipped hover spent 30% of its headroom) |
| `rowHover`'s cast against the panel's: floor and ceiling | at least `max(2.5, 0.5 × C*(surface))`, at most `max(C*(surface), 2.5)` |
| `rowSelected`'s cast against the panel's: floor and ceiling | at least `max(5.0, C*(surface))`, at most `min(C*(surface) + 4, 24)` |
| `rowSelected` against `rowHover` (the pair separation) | ΔE00 2.0 |
| `rowSelected` at least `1.0 L*` above `rowHover`, and at least `2.0 C*` more cast | +1.0 `L*`, +2.0 `C*` |
| Each row fill against `canvas` and `sunken` | withdrawn with the bar: a backdrop-relative fill IS a rung of the ladder (7 of 59 breach it) |
| The `accent` bar on `rowSelected`: ratio and ΔE00 | retired with the bar; the popup bars keep it |
| `ink` / `ink-muted` / `ink-dim` on `rowHover` and on `rowSelected` | 7:1 / 5.5:1 / 5.0:1 |
| Component triples: ink on its own fill | 4.5:1 |
| Component triples: edge (fill **or** border) against the ground behind | 3:1 |

**The list holds with no exemptions.** It carried eleven, all on `elevated` and all
in the `danger` family — eight `danger-border` edges and three `danger` text pairs —
and every one of them existed because those two roles were measured on `canvas`,
`surface` and `sunken` only, so the pair that failed was the one drawn on a dialog's
own ground. The legibility pass retired them by **re-authoring the value** (the edge
is brightened until it clears 3:1 on the lifted `elevated`) and by adding
`elevated`, `accent-wash`, `rowHover` and `rowSelected` to the lists the tone roles
are measured
against. Re-recording a pin at its new, lower ratio would have been a decision to
keep a defect whose fix is available. Five pinned ink steps went the same way: the
step is paid on lightness, `ink-muted` rises with `ink-dim`, and all 59 palettes now
clear it.

**A selection is not a tint.** A row the reader is *on* takes a row-state ground —
`sunken` inside a dialog, `rowSelected` on a panel — not the accent wash, and it
carries a non-colour mark beside it (`font-medium`, since the refinement round
removed the 2px accent bar the slash popup still uses). Two reasons, both measured.
The wash collapses onto the ground it is painted on (`obsidian` ΔE00 0.77, i.e. no
mark), and on the default palette the operator's own screenshot PASSED every
separation threshold at ΔE00 7.14 while reading 1.003:1 — the entire difference was
hue, so no ratio assertion can see the failure: the row has to be the panel's OWN
colour at a different lightness, which is now the rule rather than the escape hatch.
And in twenty-five of the fifty-nine palettes the accent's hue is more than 45° off
the panel it would tint, where no accent tint can ever be the state's only signal.

`accent-wash` keeps every one of its other uses (pointer hover fills, callout
grounds, chips, find-match, the ask-option cards, the browser tab-strip marker) and
gains **ΔE00 2.0 against every ground it is painted on** instead — half a
selection's floor, because a hover is transient and is paired with the pointer.
These are ΔE00 assertions with the 1.03:1 ratio kept only where it was already a
floor, because the failing cases are hue-only and read 1.00–1.24:1.

`ink-disabled` is the only exemption.

That grounds row is a floor, not a promise that anyone can see the step. 1.03:1
is a luminance ratio, and two grounds can clear it and still read as one
surface — the light brand palette cleared it while rendering a plain card on
canvas invisibly. The perceptual test is ΔE00, and the threshold observed in
the captured theme frames is about **2**: sage renders that card at 1.9 and
iceberg at 2.1, where the brand palette at 1.5 did not. Aim for 2 or better on
adjacent steps. The cheap way to buy it is § 2's warm ramp rather than more
lightness: ΔE00 has a chroma axis and a contrast ratio does not, so separating
two grounds by warmth at a fixed `L*` costs no assertion in this table, while
separating them by lightness costs every ink measured against them.

**Component triples are the assertion that matters most.** A pair checker passes
a control whose fill is 1.06:1 and whose border is 1.20:1 — each token is
"fine", and the control has no perceivable edge. Adding a component to the app
means adding a row to `CONTROLS` (the contract's tables, in
`src/shared/theme-engine/contract-tables.mjs`); green output about a component
nobody listed is not evidence about that component.

**Exemptions are pinned, not muted.** An accepted sub-floor pair records its
measured ratio, so moving the token breaks the pin and forces a human to
re-approve it.

What the script cannot see: alpha composites, gradients, text over images, and
any colour a third-party widget (ag-grid, CodeMirror, mermaid) picks for itself.
Those need a human and a screenshot.

---

## 4. Type

| Step | Size (at 100%) | Line height | Use |
|---|---|---|---|
| `text-display` | 28px (`1.75rem`) | 1.2 | The largest text in the app. A meaningful page or detail title, not a headline or a second tab label. |
| `text-title` | 20px (`1.25rem`) | 1.3 | Section and dialog titles |
| `text-heading` | 16px (`1rem`) | 1.35 | Group headings, card titles, pane headers |
| `text-body` | 15px (`0.9375rem`) | 1.5 | Default UI primary body (settings labels, general prose) |
| `text-body-sm` | 14px (`0.875rem`) | 1.42 (UI) / 1.6 (chat & TeamBridge prose and composers) | Conversation messages (`markdown.css`, transcript, composer, aside, Ask free-text input), TeamBridge messages and composers/editors, quiet activity and trace bars (`TurnSummary`, `CalmReceiptDisclosure`, `TodoProgress`, matching message size), sidebar navigation, buttons, inputs, tabs, descriptions |
| `text-meta` | 13px (`0.8125rem`) | 1.38 | Captions, timestamps, counts |
| `text-meta-sm` | 11px (`0.6875rem`) | 1.35 | Compact counted marks |
| `text-mono` / `-sm` | 14px (`0.875rem`) / 13px (`0.8125rem`) | 1.5 / 1.4 | Machine voice only |

Every step above multiplies its rem base by `var(--lo-font-scale, 1)` (user-adjustable in Settings -> Appearance from `0.85` / 85% to `1.35` / 135% in `0.05` / 5% steps, default `1` / 100%). Panel widths and spacing (`--spacing: 0.25rem`) stay fixed while text scales proportionally across sidebars, transcripts, composers, code editors, terminals, and diagrams.

**UI and reading faces.** `--font-sans` defaults to the OS UI stack (`System`: `system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`) so cold startup decodes zero bundled sans webfonts. Users can choose from six reading/interface faces in Settings -> Appearance: `System` (default), `Inter`, `Geist`, `IBM Plex Sans`, `Atkinson Hyperlegible Next`, and `Literata` (serif). The five bundled faces ship locally as SIL OFL 1.1 variable WOFF2 subsets (`font-display: swap`, with `font-optical-sizing: auto` on `body`). `--font-mono` (`"Geist Mono"`) remains machine voice regardless of the selected UI/reading font.

The site's display steps are deliberately absent. A desktop app has no hero, and
a 60px headline in a tool is a marketing device applied to a working surface.

**Monospace is machine voice.** Paths, code, counts, timestamps, identifiers — and
the OBJECT of a trace line, not its verb. A trace line is a sentence about the
machine, not a machine's own line (Zed `Read file` + mono path; Claude Code bold
`Read` + mono filename; Cursor `Explored 1 file` in sans; Warp sets the whole
line in mono and is the one that reads as a terminal, which § 0 names as the
failure mode). It is what lets a tool trace read as machine output without
needing a box drawn around it — which is most of how the trace redesign buys its
quietness. Monospace for emphasis, or for prose, is forbidden.

The split also decides where the trace's identity ink goes: the glyph keeps it,
the verb does not. The verb is a word in the reader's language and belongs at
text weight in `ink-muted`; the accent-coloured mono name column was the loudest
ink on the row, which is the failure this rule exists to stop. Keeping the glyph
on its identity colour is deliberate — it is 14px, and it is the only thing
separating a read from a write at a glance — so an edit that moves the glyph to
`ink-muted` to "quiet the row" has misread which half was loud.

---

## 5. Space, radii, motion

**Space** is a 4px ramp, grouped in three tiers: 4/8 within a component,
12/16/24 between components, 32/48/64 between sections. Consistency of tier
matters more than the specific value — mixed tiers are what make a layout look
unconsidered.

Default to more air and less chrome. When a panel feels busy, the fix is almost
always removing a border or a background, not tightening the spacing.

**A component does not own its outer margin. The container owns the gap.**

A component that ships `mb-4` cannot be composed: it stacks with every parent
that has an opinion, and the failure is silent because the result is still
*some* spacing, just the wrong tier. That is exactly how every settings form in
this app came to sit at 32px between fields — a component's own `mb-4` plus its
container's `gap-4` — which is section-tier spacing on component-tier content.

Margins between a component's own internals are fine; it is the **root element**
that must be free. If every caller genuinely wants the same spacing, that is
still a container concern, not a reason to keep it.

**Base radii**: 2 / 6 / 10 / 14 / 16. Derive a shared outer radius from an
inset and its inner radius when the two curves must stay concentric.

**Radius is assigned by what the object is, not by what looks good on it in
isolation.**

- **6px, controls.** Anything you click or type into — button, input, select
  trigger, textarea, tab — plus the small blocks that live at control scale:
  tooltip, badge, skeleton. A 32px-tall control cannot carry more: 10px eats a
  third of its height and reads as a lozenge, and every desktop tool that feels
  precise sits at 4–6.
- **10px, panels, frames and cards.** Things that sit over or beside content
  and are read as one block — menu, popover, select panel, alert — and, at the
  same tier, the app's in-flow surfaces: a view's own frame (board, list,
  timeline, schedules) and a panel-scale card (the agent-hub card).
- **14px, dialogs.** A dialog uses the shared floating-surface shadow at
  this radius.
- **2px** is for bars too small to carry 6: the progress track, the scrollbar
  thumb, the checkbox.
- **The [Nested dock](#composer-the-nested-dock)** uses the 14px radius on
  the editor and derives the dock radius from it plus the inset. The dock does
  not reuse the `frame` token or give the shelf its own corner treatment.
- **10px (`panel`)** is the user's message block. Keep the transcript's message
  shape quieter than the column-wide editor, the surface the user acts on.
- **Nested radii are concentric, not repeated:** an inner radius is the outer
  radius minus the padding between them. The tabs track is 10 with 4px padding,
  so its pills are 6.
- **A card's boundary is its ground, not an edge.** A card, a frame and the
  well under a board's cards separate by their step on the four grounds (§ 2);
  a hairline on a repeating card is the extra mark this system deletes, the
  way `message-surface`'s border was retired. A card nested inside a well
  takes 6 — the tabs track's own 10/6 pair (the board card in its sunken
  column). A card in a STATE keeps its edge, because the state is the
  information (the overdue board card's `warning-border`).
- `rounded-full` stays reserved for avatars, status dots and pill badges.

**Motion** — durations 80 / 120 / 180 / 240ms. Nothing in this app animates for
longer than 240ms, and only something entering the screen earns that.

- **Individual tool disclosures and text-only aggregate trace folds/turn bars
  opt into a 180ms height/opacity transition; media-bearing folds and turn bars
  remain immediate.** The shared `Disclosure` mounts its intrinsically sized
  grid wrapper lazily on open, retains children only during closing, and
  unmounts wrapper and payload afterward. Media folds atomically swap expanded
  pictures for their condensed strip: retaining both would duplicate pictures
  and grow the fold before shrinking it. A closed forty-row turn therefore does
  not pay for forty hidden payloads or closed-state media-query listeners.
  Reduced motion removes the transition and exit retention. The chevron still
  swaps (`ChevronRight` ⇄ `ChevronDown`) rather than rotating; folding hides
  rows in place, never reorders them.
- **Structural transcript replacements use one persistent slot and one payload.**
  Two inline actions becoming a three-action fold, and text-only turn segments
  becoming a bar, may interpolate their measured scalar extent for 180ms while
  the new ink fades from 0.25 opacity rather than 0 (never flashing blank). The
  leading gap and upstream document geometry stay fixed; the shared
  scroll-layout owner preserves the reader's anchor during genuine downstream
  reflow. No outgoing tree, duplicated media, sibling transforms or
  height-from-zero entrance. Media, offscreen updates and reduced motion swap
  atomically. Newly appended passive row ink fades from readable 0.25 opacity
  over 180ms in place; newly appearing post-mount tool marks (settled
  verdicts/diffs, newly available disclosure chevrons, and settled duration
  appearing from an empty slot) fade from 0.3 opacity over 120ms strictly
  post-mount, while already-visible in-place updates (working-line intents and
  tool counts, fold live clauses and counts, tool-row summaries, and ticking
  durations) stay at steady full opacity with no opacity dip; new prose in a
  live answer fades from 0.25 opacity in place. The live Markdown parse adds inline spans only for new source-matched
  prose; it never fades the previous text, an answer's parent, history, or a
  reconnected prefix. Literal code and links keep their normal rendering, and
  the final answer uses the canonical whole-message parse immediately.
- **Indeterminate liveness is exempt from the 240ms ceiling** — a shimmer or a
  spinner that must run until the machine stops cannot be capped at 240ms. One
  such element per surface, `opacity` or `background-position` only, never a
  layout property, and under reduced motion the app's existing `0.01ms` cap
  applies to it like everything else: the contract is that the element is
  **visible** with the animation never running, which the cap honours because the
  keyframes carry no `opacity: 0` start. For condensed tool groups, the active
  bar owns liveness via `<IntentShimmer>` (`lo-intent-shimmer-sweep`, 1.5s
  linear left-to-right `background-position` sweep with scheme-aware
  `light-dark()` + `color-mix(in oklab)` trough/peak tokens for 5x–8x peak-to-trough
  dynamic range across all dark and light themes + Window Glass, anchored to the
  monotonic clock so phase stays unbroken across updates, 150ms dwell on rapid
  intent swaps, 400ms grace on inter-tool thinking gaps, and 200ms cross-fade to
  dimmed `text-ink-dim` on settle with zero active animations once settled). Under
  reduced motion or forced colors, the sweep layer is hidden and the accessible
  base text renders statically at full opacity. `<WorkingLine>` yields inside its
  reserved `min-h-[1lh]` slot whenever an active collapsed bar owns liveness so
  only one pulsing/shimmering element paints on screen.
- Transition `color`, `background-color`, `border-color`, `opacity`, and
  `transform` only for entrances.
- **Nothing lifts, scales, or translates on hover.** Hover is a colour step.
- Reduced motion is a contract: `styles/index.css` caps every duration at
  0.01ms. It **caps** rather than disabling, because a cancelled animation can
  strand an element on its `from` keyframe — which is how content ends up
  permanently invisible. (That exact defect shipped on the marketing site: 16
  elements with `opacity: 0` that never animated away under reduced motion.)

#### Agent presence: the pointer over a page, a documented exception

The agent's pointer drawn over a browser tab's page (`src/main/browser/presence/`,
painted inside the page, never in app chrome) follows its own motion rules. It is
a pointer, not a surface: its job is to show where the agent is acting and what
kind of action it is, on a page this app did not author. Operator-directed
(2026-12-01); the reference is a pointer that glides between targets, changes
glyph with the action and marks a click where it lands.

- **Travel.** `transform` translate between targets, 120-220 ms by distance
  (`0.45 ms/px`, clamped), `cubic-bezier(.6,0,.2,1)`. Never longer, and never a
  curve or a spring.
- **Acknowledgement.** One click burst per action, `transform: scale` and
  `opacity` only, finished within 930 ms, never looping. A new click replaces
  the previous burst.
- **Mode change.** The arrow, thinking, keyboard and scroll glyphs cross-fade
  and scale into each other in at most 650 ms. The arrow is fully opaque within
  120 ms, the shortest travel, so it never lands half-formed; a glyph that is
  leaving, the thinking dots included, is gone in 192 ms.
- **Liveness.** One indeterminate loop at a time, inside the glyph: the thinking
  dots or the keyboard keys (`opacity` only), or the scroll wheel (`opacity`
  plus at most 3px of translate). The loop is a chase, never a unison pulse: the
  four dots run 350 ms apart and the keys light one at a time, so some part of
  the glyph is always at full strength. The intent label never shimmers.
- **Arriving and leaving.** `opacity` over 240 ms; 120 ms when a person takes
  over. No flourish on leaving: the pointer goes quiet the way a finished action
  does (§ 7).
- **Strokes.** A glyph may carry a 1.5px contrasting outline (1px on the dots)
  and the burst is a 2px ring. These are the drawing itself, made legible on a
  background we do not control; they are not surface edges. The intent label is
  a floating surface and keeps the ordinary rule: one shadow, never a border.
- **Colour.** Fixed light and dark pairs taken from the two `localOperator*`
  palettes and chosen by the luminance of the page under the pointer, not by the
  active theme. A theme's roles are asserted against that theme's own grounds;
  none of them is asserted against someone else's page (measured: 0 of 41 dark
  palettes' `accent` reaches 3:1 on a white page).
- **Reduced motion.** No travel, no morph, no loop. Every glyph is visible in
  its rest state, and a click is still marked: a static disc and ring shown for
  240 ms. No keyframe starts at `opacity: 0`.

Why scoped: everywhere else in the app attention belongs to the work, and the
240ms ceiling stands. Nothing outside the page overlay may cite this block, and
the presence control in the address row follows the ordinary rules (no
animation; text changes in place).

#### First-run stage: a documented exception, not precedent

First-run setup (`features/onboarding/onboarding-stage.css`, scoped to
`[data-lo-onboarding-stage]`) breaks four rules above on purpose, and only there:

- **Motion length.** The intro holds 2.2 s and the hand-off takes 920 ms
  (`INTRO_HOLD_MS` + `HANDOFF_MS` in `onboarding-intro.ts`: the whole
  auto-playing sequence is 3.12 s, under the design kit's 4.4 s budget). It is the one
  screen whose job is a brand moment rather than a task, and it is skippable by any
  key, click or wheel. Under reduced motion it does not play at all: the stage opens
  on the sign-in final frame, and every entrance there is `animation: none` over an
  end-state base style, so nothing can strand on a `from` keyframe.
- **A gradient fill and a bloom on one button.** "Continue with Radient" is the
  page's single decision, so it alone gets an `accent-hover → accent` fill and a
  painted (not shadowed) glow. Hover and press stay colour/opacity steps; focus is
  the system outline, never the glow. In light palettes `accent-hover` is darker, so
  the gradient deepens and label contrast only rises.
- **A 44px button.** The same button, for the same reason. Everything else on the
  stage keeps the standard sizes.
- **Atmosphere.** A vignette, a paper pool and a faint `accent-alt` light under the
  live helix, all `radial-gradient`s centred on `--horizon-y` so they travel with the
  helix during the hand-off. Forced colours drops all three.

Why: the operator found the old 640px setup dialog "flat and unexciting", and the
first screen is where a new user decides what kind of product this is. Why scoped:
the stage effects do not carry over to task UI, where attention belongs to the
work. The helix motif itself can travel under the narrower rule below.

#### Signature helix: optional brand motion

The helix frames a stationary Local Operator mark with front and back strands
crossing around it. Use the motif sparingly for an opted-in brand moment, not
as a loading signal, control, repeated card decoration or substitute for the
mark. The desktop references are the shared
[`BrandMark`](../src/renderer/src/shared/components/common/brand-mark.tsx),
[`NewChatHorizon`](../src/renderer/src/shared/components/composer/new-chat-horizon.tsx),
its [scoped styles](../src/renderer/src/shared/components/composer/new-chat-horizon.css)
and [motion controller](../src/renderer/src/shared/components/composer/new-chat-horizon-motion.ts).
Reuse the composition, not the first-run timeline, glow, sign-in button or
renderer dependencies. Keep the effect inside its own space, with restrained
palette-role colour, no layout shift and no obscured content or controls.

**For public assets and pages:** start with an approved still or the canonical
mark. If you add motion, the still/mark must work on its own when playback is
unavailable, reduced motion or forced colours is on, or the input is touch or
keyboard rather than a mouse. Pointer response is an optional enhancement:
keep it off on touch, away from hit targets, and never require hover or
animation to read content or act. Keep decorative art out of focus order and
assistive announcements; expose the brand name separately if the art is the
only identity. Suspend work when the page is hidden or the effect is offscreen;
stop listeners and animation on unmount. A poster, thumbnail, export or
screenshot should still read as the brand without motion. This is guidance for
reuse, not a claim that a public asset or page has already adopted it.

### Icons

**`lucide-react`, one stroke weight, and the weight is never written down.**

The weight is lucide's own default of 2. The rule is expressed as an absence —
`strokeWidth` does not appear on an icon anywhere in the tree — because a
default costs nothing to keep in sync and a restated value drifts. It already
had: five weights (1.5, 1.75, 2, 2.2 and 3) had accumulated across 18 call
sites while the other ~290 icon renders in the app sat on the default and
looked fine.

Lucide draws on a 24px grid and scales the stroke with the box, so one value
is one pen at different zooms. At the sizes below a 2 renders as 1px, 1.17px,
1.33px, 1.67px and 2px — from 14 up, that is the range where an icon still
outweighs the 1px `hairline` beside it and roughly matches the stems of the
500-weight label it weighs against. A 1.5 at 16px renders at exactly 1px,
which is what the chat header's canvas toggle was doing: an icon with the
visual weight of a divider.

**Sizes: 12 / 14 / 16 / 20 / 24.** These are not free choices. 14, 16 and 20
are the icon slots `Button` already defines, and an icon inside a control has
to agree with the control.

| Size | Where |
|---|---|
| 12 | inline with `meta`, and inside anything smaller than a 28px control — `badge`, the canvas tab's close button, the variables viewer's dense rows |
| 14 | `Button` `sm` and `icon-sm`; inline with `body-sm` |
| 16 | the default — `Button` `md`, `lg` and `icon`; list rows, nav items |
| 20 | `Button` `icon-lg`; a standalone glyph labelling a settings row |
| 24 | a page header, beside the `display` step |

**12 is where the one-pen rule bottoms out**, and it is on the ramp because
16 sites need it, not because it is comfortable. A stroke of 2 renders at
exactly 1px there — the weight the paragraph above calls a divider. It holds
only because weight is stroke times contrast: a `hairline` is the faintest
border in the system and a 12px glyph is `ink-dim` or darker. There is no
margin left below it. So the answer under 12 is to stop shrinking, not to
thicken — and there is now no site in the tree that goes lower: the keyboard
cap's glyphs are drawn at the 12px its own text is set in, and the
`inline-edit` footer, which used to pin them to 10px with `[&_svg]:size-2.5`,
scopes its override to the caps at `size-3` instead (design round 1, D5).

Above 24 is illustration rather than iconography: 28 in the onboarding
congratulations, 32 in the installer carousel and the two file dropzones, 48
in the error boundary and the agents empty state. It does not belong in a
toolbar or a row.

Sizes off this ramp still exist and are drift, not exceptions — 18 at eleven
sites, 19 at three, 22 at two, 26 at one. Every one of them is set through
lucide's numeric `size={n}` prop rather than a `size-*` class, which is why a
`size-*` sweep reports the tree as clean when it is not.

**When a glyph reads thin, change its size, not its stroke.** The checkbox is
the worked example: a 12px tick needed `strokeWidth={3}` to hold its weight,
so it became a 14px tick at the standard weight instead. One pen at four sizes
is a system; two pens is a defect a viewer notices without being able to name
it.

`strokeWidth` on a recharts `<Line>` is chart geometry, not an icon, and is
the one place the prop legitimately appears.

---

## 6. Focus, disabled, and the two rules people break

**Focus ring is `outline`, never `box-shadow`.** An outline honours
`border-radius: inherit`, but it is NOT exempt from clipping: an outline is ink
overflow, and an ancestor's `overflow: hidden` (or `overflow-clip`) cuts it
exactly as it cuts an outset shadow. This file claimed otherwise until design
round 1's D3 of the inline-rename work — a premise `styles/index.css` had
already corrected, and the wrong premise is how a clipped ring (the pencil's,
in the header's one-line clip band) went unchecked. Choose outline because it
follows `border-radius` without a shadow layer, and give a ring that must sit
near a clipped ancestor a non-clipped wrapper. This app is mostly scroll
containers, so a box-shadow ring silently disappears in exactly the places
keyboard users need it. `:focus-visible` only — a mouse user clicking a button
should not get a ring.

**Disabled changes colour, never opacity.** An opacity-faded control fades its
own background too, so the same disabled button lands on a different colour over
`surface` than over `sunken`, and neither was designed. MUI applies
`disabledOpacity` in eight components — AccordionSummary, Autocomplete, Chip,
ListItemButton, MenuItem, PaginationItem, Rating, Tab — and all eight are
neutralised in `base-theme.ts`. That list is written out so it can be re-checked
against a future MUI version rather than remembered.

---

### Window glass (translucency, off by default, opt-in where supported)

Settings > Appearance can make the window translucent: the OS draws the blur
(macOS vibrancy) and the app paints its grounds at an alpha over it. Window
glass is **off by default on new installs** across all platforms
(`defaultEnabled: false` in `src/shared/window-glass.ts`) so the app starts on
the crisp solid blended-inset ground. On macOS, users can opt in live where the
machine can composite vibrancy (defaulting to 80% intensity once enabled);
Windows 11 `backgroundMaterial` and Linux stay off and greyed with the reason
(unverified / no native blur), and Reduce transparency keeps the solid look.
Where glass is off or gated, nothing below applies and the shipped look is byte
for byte unchanged. The decision lives in `src/shared/window-glass.ts`; the floors in
`src/shared/window-glass-floors.json`, derived by `scripts/derive-glass-floors.mjs`
and asserted on all 59 palettes by `scripts/contrast-contract.mjs` ("window glass"
and "glass row / text field / focus ring" rows). Never hand-lower a floor: re-derive.

**Luminance-clamped subtle panels and tear-free isolation.** In-flow interactive
surfaces on canvas glass (Overview card, AskBar) opt into
`data-glass-panel="subtle"`, painting the palette-derived recessed lane tone
(`--lo-glass-lane-tone` at `--lo-glass-a-lane`, receding toward `sunken` on dark
palettes and lifting softly toward `surface` on light palettes, with an inset
`hairline` edge) instead of an over-bright white ink veil, keeping row hovers
alive inside. Over glass, `.composer-dock` strips its solid-mode specular ridge
and exterior drop halo so neither bleeds muddy grey or over-brightens the dock.
`.workspace-frame` and every scroll-masked list (`[data-lo-sidebar-edge-cues]`,
`[data-lo-pane-edge-cues]`, `[data-workspace-inset] [data-lo-canonical-transcript]`)
establish `isolation: isolate` so backdrop blurs and scroll-driven edge masks
never bleed past rounded corners or tear against macOS vibrancy.

**Blended inset coverage for Notifications, Right Canvas, Library, and WYSIWYG.**
On `main`, Notifications paints `data-glass-region="canvas"` directly, docked
Right Canvas blends on `bg-canvas` when opaque and `data-glass-region="pane"`
when glass is active (with its outer-bar active tab pill using the translucent
Browser tab ink veil rather than an opaque slab, and narrow Right Canvas
overlays rendering solid `bg-elevated`), and the shared Markdown WYSIWYG gates
`data-glass-plane="clear"` strictly on active glass
(`data-glass-plane={glassSurface ? "clear" : undefined}`). On `main`, Library
currently wears unconditional `data-glass-split` while its left `page-sidebar`
filter rail remains shipped (see below); once the incoming
[Library](./design/library.md) and
[WYSIWYG editor](./design/wysiwyg-editor.md) target specs land, Library will
paint `data-glass-region="canvas"` across its full-width blended inset and apply
`data-glass-split` only while a docked `data-glass-region="pane"` detail is
open, and WYSIWYG inline code (`bg-ink/[0.06]`) and code blocks (`bg-ink/[0.04]`)
will render with translucent ink washes across light, dark, and glass grounds.

**Two coverages, and what each one is.** *Sidebars only* makes the navigation columns
glass (the app sidebar, the right-hand panel rail, the collapsed strip, the status band
along the window's foot, and a page's own column: the Settings nav, the Agents rosters)
and leaves every page and pane solid. *Full app* adds the conversation canvas, the
pages and the side panes. A third "sidebars and chrome" tier existed in the first
round and was removed (review D1): its one extra element was the status band, which is
0 px tall except while an update offer shows, so it painted zero different pixels from
*Sidebars only*; a header-only tier cannot be made real cheaply, because a glass strip
over the opaque canvas backing shows the canvas, not the desktop. A profile written by
that build reads back as *Sidebars only*. `scripts/window-glass-cdp.test.mjs` asserts
the two coverages differ on the chat route, so a future tier cannot ship as a label
for nothing.

**One alpha-owning layer per region.** `data-glass-region` marks the OUTERMOST
ground of a column (`sidebar`, `page-sidebar`, `canvas`, `pane`, `panel`); a marked
region nested inside one of the same kind is cleared, so the alpha is painted once.
Grounds of the same role stacked each carrying alpha COMPOUND (0.82 over 0.82 is
0.97), which is the seam between a sidebar's nav block and its list pane.

**Pages that own separate regional grounds** (Settings, Agents, Library on
`main` while its `page-sidebar` filter rail remains shipped — conditional on
docked detail in the incoming [Library target spec](./design/library.md) — and
the legacy Browser route) must not paint the route backing under those regions
(measured in review: a 0.67 column over a 0.59 backing read 0.86). Such a page marks
its root `data-glass-split`; under glass, the backing and root paint nothing, and the column
paints the RAW alpha over the desktop (so it equals the app sidebar beside it), and only
the content column (`canvas-content`) paints the canvas: opaque under *Sidebars only*,
at its alpha under *Full app*.

**What the guard measures.** `scripts/window-glass-cdp.test.mjs` boots the built app
and, for each of the chat, Settings, Agents, Projects, Browser, Schedules and Agent hub
routes, walks a grid of points through every region that route must contain and fails on
a region it cannot find (a guard that skips what it cannot find measures nothing), on a
spread within a region, on an effective alpha that differs from the role variable, on
the page column differing from the app sidebar beside it, on an opaque slab inside a
glass region, and on anything not fully opaque outside the chosen coverage, and on a
composer region that draws a border at rest (asserted by width: inspecting only
alpha missed v0.34.55's glass-only edge; operator report, 2026-10-17). A stylesheet
scan also checks the `data-glass-region="composer"` rules for border declarations;
it does not drive the separate popup window. Round 2 adds the composer field
alpha, the block veil (a project card's own alpha), the board's clear well, and
the Browser chrome band (which must
measure equal to the app sidebar). Projects cards are data-dependent: on a profile with
no projects the test REPORTS that it could not measure them rather than passing over
them. It does NOT cover every route (Mesh, Console and others are not audited) or any
state a fixture cannot reach (a running tool row is a contract row plus a QA frame), and
it needs a display, so no CI job runs it (`pnpm test:window-glass`; a result quoted for
it is a LOCAL display run, never a CI result).
Do not give a new ground inside a region its own `bg-surface`
expecting it to stay solid: it will be cleared or it will show as a slab; add the region
marker instead.

**Blocks, wells and chrome (round 2).** A text-bearing BLOCK whose fill was its
only boundary on the flat system (a user message bubble, a project card, an Agent
hub card, a detail block) is a **tint** on glass, not a solid: the palette's `ink`
at the derived `blockVeil` (dark 0.09 / light 0.12) over the canvas glass. Its step
off the ground is held at ΔE00 4.0 on every palette and every material tier - the
flat `messageSurface` floor's own promise, which no role alpha could keep (an
`elevated`/`messageSurface` alpha floor measured 0.77 dark / 0.46 light and
collapsed to ΔE00 0.9-1.2 off the canvas on rosewood/oneLight/iceberg). The block
keeps no hover fill on glass: there is no AA room for a step above the veil
(measured: +5% breaks `inkMuted` to 4.03 on synthwave), so the pointer affordance
rides the cursor and the block's own controls. Off glass the flat hover is
untouched.

A WELL behind blocks (Mesh's graph frame) **paints nothing** on glass: a well
never sits under a veiled block as an INK layer - two stacked inks break AA, and
the alpha-owning law forbids it. A well that is a TRACK (a segmented control, the
Settings usage and filter tracks) keeps the field overlay;
`data-glass-well="clear"` is the painted-nothing kind. A well that must READ as
structure on a translucent page is a LANE (below), which is a surface wash, not an
ink. Sticky headers (scroll-under) inside a covered region are **bands**, not
solid plates: the field overlay, the same treatment the list view's team bands
have shipped since round 2. A solid header in a translucent column is the hard
seam the operator photographed; a translucent one is a field step whose text
contrast the contract asserts (ink and inkMuted AA, inkDim 3.5 on the band). The
chips, badges and avatars inside a block stay solid, as before.

The [Nested dock's editor](#composer-the-nested-dock) is a **field**, not a
pane. On canvas glass the writing well uses the field tint, and the shelf is
lighter still; neither adds an opaque backing or a resting edge. The inset
finish changes highlights, not which surfaces the selected mode covers.
A **running tool row** is the selected step's ink
overlay (`--lo-glass-a-row-work`, the same alpha as a selected row: both mean "this
row is the subject"), never the `elevated` slab it wears flat; a failed row keeps
its `danger-wash` until a danger overlay is derived (V2).

A **chrome band** inside the Browser route (the tab strip and URL row) wears the
app sidebar's own paint - `surface` at its floor, RAW over the desktop - and the
route host paints nothing while a live page and its opaque webview cover it.
The strip and the URL row are ONE band: the note's "strip = chrome + field
overlay" composition was withdrawn because the field's 5% ink lifts a dark
palette's band, and the active tab's own selected step over it put its `inkDim`
mark (the globe / loading spinner) at 3.21:1 on cyberpunk and below the 3.5
floor on 18 of 59 palettes, on both shipped tiers; any field alpha small enough
to hold the floor measures ΔE00 0.45 off the band, which is not a step. Without
a live page the bars paint **nothing** (their `sunken`/`elevated` utilities are
cleared too), so the route host's pane rung is the only ground in the loading,
error and empty states. Under *Sidebars only* the whole route stays flat.

**What stays solid under *Full app*, by design** (the Settings copy says so in one
sentence): web pages in the browser view (the page paints itself), document and
media viewers' own grounds (PDF, image, video, audio), code and diff grounds, a
message's reply quote and attachment tiles, the leave-flow surfaces that sit over
a scrim or carry their own motion (dialogs, sheets, the palette, toasts, drag
previews), theme preview tiles, and small deliberate marks. The OTHER leave-flow
surfaces - menus, context menus and submenus, tooltips, popovers, select lists and
the update card - are not solid: the operator reported them as opaque plates over a
translucent column (#1706), so they take the floating layer's derived translucency
(`--lo-glass-a-overlay`) behind a 12px backdrop blur, which is what keeps the
column under them from reading through. Their edge on glass is § 2's contact
shadow, darkened, never a stroke. The exception is a panel over a live page:
while the browser draws its picture of the page under an open overlay
(`data-browser-live-composite` on the root), these panels take the opaque plate
(`--lo-glass-a-overlay` pinned to 1 on the root), because the page is an opaque
arbitrary ground, not the app's column, and the muted ink on the translucent
panel fell to 3.36:1 over a white page. A panel's own *frame* (the Schedules list, the Agent hub category
rail) is a surface and goes glass; the cards inside it are blocks (tints). The
canvas, ask, run-detail, console and code-review panes are text-bearing panes: on
glass their ROOT is the pane ground and every plane inside them is clear or a
band (round 3 below), so the column reads as one translucent surface instead of an
opaque root behind opaque descendants.

**Per element, on glass:**

| Element | On glass | Why |
|---|---|---|
| Column grounds (sidebar, rail, status band, canvas) | role at its derived alpha | AA ink over the worst backdrop, floors per material and scheme |
| Text-bearing panes (canvas, ask drawer, run panel, console, code review, browser) | `pane` region: `elevated` at its floor; its visible planes are clear or bands (round 3) | text must stay legible over any desktop, and one opaque plane behind the root is glass in the one place nobody looks |
| Text-bearing blocks (message bubbles, project/hub/node cards, detail blocks) | `data-glass-block`: `ink` at `blockVeil` over the canvas glass | the fill is the block's only boundary; a relative ink step never vanishes |
| Composer editor | `data-glass-region="composer"`: ink 5% (a field), no edge at rest | the [Nested dock](#composer-the-nested-dock) keeps its local focus indicators on or off glass, not a frame around the dock |
| Chrome band (Browser tab strip and URL row) | `data-glass-region="chrome"`: `surface` at its floor, raw over the desktop | it is the sidebar's rung, so the two read as one edge |
| Running tool row | `data-glass-state="running"`: ink at the selected step | an in-flight row is the subject; an opaque rung was a slab |
| Chosen row inside a veiled block (ask options, `Other`) | stays `bg-sunken` (one role fill) | a chosen row is a selected SURFACE: the selected ink (0.08) over a veil (0.09-0.12) is the forbidden stack, so the fill is the only layer and the mark is the selection channel |
| Well behind blocks | `data-glass-well="clear"` paints nothing | a well-as-ink never sits under a veil |
| Lane (the Projects board's well and column strip) | `data-glass-lane`: the derived scheme role (`sunken` dark / `surface` light) at a scale of the page alpha, over the page glass | the card's veil is the only ink under its text; a wash that tracks the slider keeps its step at every frosted/clear position instead of one |
| Segmented-control tracks, bands | ink overlay at 0.05 (`data-glass-well` or `role=tablist`) | a track is a well, not a block |
| Selected Browser and docked Right Canvas tabs | palette `ink` at 0.11 over the glass | shared stronger step off the outer band, distinct from hover |
| Row hover / selected (nav, list rows, rail, other tabs) | palette `ink` at 0.05 / 0.08 over the glass | an opaque pill is a hole; a faint tint vanishes over a bright desktop. An ink overlay is a step relative to whatever the ground is |
| Text fields, outlined controls, segmented-control tracks | ink overlay at 0.05; `border-control` mixed toward `ink` by `controlMix` | the BORDER carries the 3:1 edge, the fill only lifts it |
| Focus | `outline`, never a fill; `accent` held 3:1 against the glass ground | unchanged from section 6 |
| Pressed (`active:bg-sunken`) | stays opaque `sunken` | a sub-200 ms state of the control, not a surface |
| Primary buttons, avatars, brand mark, banners | unchanged, opaque | small deliberate marks, not grounds |
| Sticky headers (scroll-under) | `data-glass-plane="band"`: the field overlay | a solid plate in a translucent column is the seam the operator reported; the band's own inks are contract rows |
| Sticky headers over MOVING content (a section header that rows scroll under) | `data-glass-plane="band-backdrop"`: the pane's own `elevated` role, floored at the elevated alpha, plus a `backdrop-filter` blur | a 5% ink wash over moving content hides nothing, and the band's ground is whatever is scrolling under it, so the band needs an alpha FLOOR of its own - and that floor holds EVERY ink the band carries at its own register: `ink` and `inkMuted` at 4.5, `inkDim` at 3.5 (`GLASS_STATE_DIM_FLOOR`, the register a count wears). Deriving it against the label's ink alone was the bug: a CONTRAST PRESET took the count to 3.28:1 on a band that floor had fixed at 0.81 (QA round 1's Q-1; the floor's existence is design round 1's D1, and the term landed in #1714). What the term cost, fleet-wide: 50 of the 59 palettes' floors rose, 9 were unmoved, none fell, and the fleet floor stayed 0.88 dark / 0.78 light because the palette that bound it already sat there. That spread is a one-off result, not a guarded invariant: `scripts/derive-glass-floors.mjs --check` asserts the committed floor is not BELOW the derived one (one-directional) and `scripts/contrast-contract.mjs` asserts the band's per-ink rows |
| Popout (quick send) | card ground `surface` at its floor raw; input a field; picker sheet solid | a single floating HUD on the window's material |

**Planes, bands and lanes (round 3).** The operator's report: the left sidebar
read as glass while the right-hand canvas panels did not. The pane ROOT was
already `pane`; the visible surfaces inside it were the problem, and every one of
them painted an opaque role fill. The model names the three things a surface can
be on glass:

| Class | Marker | Paint |
|---|---|---|
| Ground (a column: the pane root, the page canvas) | `data-glass-region` | the role alpha, one alpha-owning layer per region (unchanged) |
| Plane (a scroll container, list body, viewer body, tab strip) | `data-glass-plane="clear"` | nothing: the region owns the alpha, and a second role fill is the opaque island the report is about |
| Band (a sticky section header, a toolbar that masks what scrolls under it) | `data-glass-plane="band"` | the field overlay (ink 5%), the same step a track or a field wears |
| Isolating band (a band whose content MOVES under it) | `data-glass-plane="band-backdrop"` | the `elevated` role - a pane's own ground, and one step UP from the page's when the band sits in a PAGE rather than a pane - floored at the band's derived alpha, with a `backdrop-filter` blur: the band's ground is the content passing under it, so a published alpha derived against a static ground is not enough for the ink on the band to clear its floor |
| Block (a text-bearing card whose fill is its boundary) | `data-glass-block` | the derived veil (unchanged) |
| Lane (a well that must read under veiled cards) | `data-glass-lane` | the derived scheme role at `pageAlpha * scale` (tracks the slider) |

**An isolating band on a PAGE, not in a pane.** The rows above describe the band from inside a pane, where its role IS the pane's ground. A page that owns its ground (Notifications, Projects, Library, Settings) has no `pane` region at all: its material is the route's `canvas` ground, so the same band rule gates on the page's own `data-glass-region="canvas"` marker and the band takes the `elevated` role there too - one role step UP from the page, which is what makes it read as a band rather than as a thicker page. It is not the page's own canvas role, and the reason is measured rather than stylistic: at the band floor over the scheme's extreme, that role misses the ink floors on 17 of the theme set's 18 light palettes (all but `highContrastLight`), while `elevated` clears them on the whole fleet. The floor it takes is the one the band row derives, against every ink the band carries, so the count survives a CONTRAST PRESET here as well as on the authored palettes.

**The isolating band is not see-through, and that is a decision, not an unfinished
job.** At the shipped 80 % the desktop's share through the Notifications band is
1.96 % dark / 2.35 % light against 38 % / 32 % through the page beside it (the
band's own rect carries alpha 0.980 dark / 0.976 light in the frames), and over the
one wallpaper the evidence set composites - a synthetic bright desktop, not an OS
capture - the band's step off that page reads 3.17:1 at base and 2.56:1 at head,
dark (`docs/pr-evidence/notifications-glass/`). The 1.11:1 dark-desktop end is not a
read from that set and cannot be: it is arithmetic from PR #1714 round 1's design
review, its dark-wallpaper x dark-theme cell, computed from the two-alpha model that
#1714's own body retires once the frames show the band does not stack the way that
model assumes. The step is the point: a header that let the desktop through as
freely as the page beside it would stop reading as a header.
The floor above is derived against the MEDIA hazard - a bare white or black under
the band, the worst a material can put there. A notification row is the TEXT-ROW
hazard instead: what passes under the band is text, not a photograph of a desktop,
and measured under the band's own blur it puts the same three inks at 0.63 dark /
0.32 light - the same round-2 design review blurred a real row at the band's own
radius, took the brightest pixel (`#7b7a73` dark / `#aba69e` light) and solved the
floor against it. That measurement holds only for a surface whose rows are text all
the way under the band, and round 2 makes the class opt-in per surface and forbidden
wherever media can pass under the band - an image preview or an avatar travelling
under it puts the media hazard straight back. That restriction is why it is a class
and not the global floor. Those are the numbers a see-through header would buy, and
they are why it is not shipped. At 0.63 dark the projected desktop share rises to
about 14 % - the band's own 37 % over the ~38 % the page already leaves open - so
the header stops covering the thing it exists to cover. At 0.32 light the band's
step against the page collapses toward 1.0 and the header stops reading as a header
at all - a worse defect than the isolation it was trying to avoid. Anyone who wants
a see-through header has to beat that measurement first, and then add a surface-class
opt-in to the derivation plus a `CONTROLS`/contract row rather than hand-picking a
number.

**What this surface has not measured.** The updates drawer's Unread/Read switch and
the Finder file-list band wear the same well and band rules but have not been driven
in an isolated lane (both need a live conversation), and the wallpaper worst case
here is a declared composite of the app's own alpha frames rather than a capture
over a real desktop.

**Inside a covered pane, the selected tab is an overlay, not an opaque
pill.** This is the nested pane rule, not the [Chat workspace title-bar
rule](#shared-inset-chat-workspace). A tab's opaque `bg-surface` / `bg-elevated`
fill is a hole in a translucent pane strip. Its selected state takes the ink
step (8%), the same as a selected row, over a clear strip: 8% over a strip's own
5% field would stack to 12.7% and put `inkMuted` at 4.18:1 on dracula. Measured at 8% over
the pane: `inkMuted` 4.76:1, `inkDim` 3.92:1, `ink` 6.16:1 - the worst palette,
all three material tiers. A row HOVER inside a covered pane is the row-hover ink
overlay; the rail's `hover:bg-surface` / `hover:bg-sunken` utilities are translated
by one rule rather than rewritten call site by call site. THAT TRANSLATION STOPS AT
A VEILED BLOCK: ink 5% over the veil measured `inkMuted` 4.30:1 on synthwave
(round 1, F1), so a hovered option row or footer button inside one paints no fill,
and the affordance rides the cursor, the mark, and - where the label is still muted
- a `hover:text-ink` step (a TEXT step, which does not move the ink ground; a label
already at `ink` has no brighter step and is cursor-only there). The suppression is
gated on the VEIL's own condition (`canvas`), not on the pane rule's structure: the
fleet asks drawer's pane is a sibling of `<main>`, and round 1's main-scoped rule
never matched it (round 2). The ask card's own worst, recomposed over all 59
palettes x 3 tiers x 101 positions on its net `elevated` pane: `inkMuted` 4.64:1
(dracula/popover; 4.67 at 80), `inkDim` 3.70:1 (the 3.5 state floor), card ΔE00 4.16
off the pane (the 4.0 veil floor) - every floor holds, the `inkMuted` margin over AA
is 0.14 at the worst point. Independent QA reproduced the same sweep (4.64 worst).

**The lane wash is derived, not chosen - and it tracks the slider.** `laneWash` is
a `{role, scale}` pair per scheme: the lane paints `role` at `pageAlpha * scale`
(`sunken` at 0.73 on dark, `surface` at 0.72 on light), so the step is held at
every slider position rather than at one claimed "binding" point. Round 1 measured
the fixed-alpha version: the page's alpha runs `0.66 -> 0.96` as intensity FALLS
while the old wash stayed at `0.76 / 0.41`, and the lane fell to ΔE00 0.59 on dark
at 25 and 0.99 on light at 0 - "80 is binding" was inverted. The role is derived
with the scale because a role's distance from `canvas` bounds the step at the
opaque end: dark `surface` is only ΔE00 1.3-1.6 off `canvas` on several palettes and
cannot clear at any alpha, while dark `sunken` can; light is the reverse. The lane
cannot be an ink overlay: the card above it already spends the ink budget on its
veil, and ink 5% under the veil measured `inkMuted` 4.03:1 on synthwave. Measured
over all 59 palettes at 80: lane ΔE00 1.82-5.73 off the page, card ΔE00 4.39-6.37
off the lane, `inkMuted` on the card 5.27:1 minimum, `inkDim` 4.14:1. The contract
asserts every slider position; the tightest shipped step is ΔE00 1.53 at
intensity 2. The lane's flat form is the opaque `sunken` well, unchanged.

**The sounds surfaces are covered by the block and field rows.** The sound
player's waveform and clock are `ink-dim` / `ink-muted` on the message block's
veil, which the "glass block veil" row asserts at AA / 3.5 over every palette; the
audio attachment is a bordered tile on `surface`, a control ground covered by the
flat contract. No separate numbers are needed, and the sounds lane's own
capture-gate fixes are not duplicated here.

**The one relaxation:** `inkDim` (captions, placeholders) is held to 3.5:1, not 4.5:1,
on a hovered or selected row, on a field's fill over glass, and on the block veil (a
node card's state caption is the case that ships); `ink` and `inkMuted` keep AA. No ink overlay can keep `inkDim` at 4.5:1 (the flat system already ships it
at 5.0 on `rowSelected`), and holding it would force every dark ground to alpha 1.0,
which switches glass off.

**Limits:** a state's visibility is held at a fixed overlay alpha and a minimum
step (ΔE00 1.5 hover, 2.5 selected) on every palette; the floors assume the measured
worst backdrops of each material over a flat desktop, not an arbitrary wallpaper.

**Floors versus the evidence frames' backdrop (the envelope).** The floors are derived
against the material's own composite grey over its worst flat desktop
(`BACKDROP_GRAY` in `scripts/derive-glass-floors.mjs`: 199 for the light
under-window tier, 81 dark), because AppKit lifts a black desktop to that grey. The
PR's evidence frames are a two-layer reconstruction with NO material under the app, so
a frame's black or white band is OUTSIDE that envelope: the light `inkDim` caption
reads about 3 over the black band and 5.12 over the measured 199 (derived with the
same arithmetic as the floors, `localOperatorLight` surface at 0.73). A ratio read
off a frame's black band is therefore not a floor breach; the floor is the number in
`window-glass-floors.json`, asserted by `pnpm check-themes`. An arbitrary wallpaper
darker or lighter than the measured worst case is the stated limit above.

**Panels at Full app (a stack limit).** A panel's frame (the Schedules list, the Agent
hub category rail) rests ON the canvas backing, and the net-alpha arithmetic cannot
make it more see-through than the layer under it. On light palettes the canvas target
(0.78) is higher than the surface one (0.73), so the frame lands at the canvas's tone and
the step between page and frame is zero there (dark palettes keep a 1 point step). This is
accepted rather than fixed: the rows' own hairlines carry the separation, as they
did on the flat panel tier, and giving the frame its own rung would stack a second
alpha over the backing. `scripts/window-glass-cdp.test.mjs` encodes it as
`max(surface, canvas)`.

**A window enabled live on macOS stays active when unfocused.** `visualEffectState` is a
CONSTRUCTOR option (Electron 44's `setVibrancy` takes only `animationDuration`), so the
main window and the mini view are both built through `glassWindowOptions` (the popout
carries the same `visualEffectState` and the same argv glass fact), so both are built
with `visualEffectState: "active"`, including when glass is off:
without vibrancy it is inert, and it is only one key added to an otherwise off window. A
live `setVibrancy` therefore creates the same active-state material a launch with glass
already on gets. Before this, the live view kept the `followWindow` default and went flat
whenever the window lost key - the operator reported exactly that on 0.34.53 (the glass
appeared after a focus change, no restart) - which is the defect this construction value
fixes.

## 7. Showing agent work: the trace hierarchy

This is the part of the app most likely to drift back toward a developer tool,
so the intent is written down rather than left to taste.

An agent turn can contain: prose to the user, a question for the user, a tool
call and its output, internal reasoning, and a security notice. Those are **not
equally important**, and the interface must not present them as though they are.

**The hierarchy, most prominent to least:**

1. **A question for the user.** The agent is blocked and waiting. This is the
   only thing on screen that needs a decision, and it must be unmissable —
   its own affordance, not a paragraph that happens to end in a question mark.
2. **The answer.** Final closing answers, non-tool handover responses, the
   turn's latest visible agent prose (staying bright across trailing tool calls,
   activity bars, `TodoProgress`, `collapsed_segment`, steers, or an interrupted
   turn without a closing answer), and attention-bearing messages (streaming
   prose, Ask introducers, refusals/errors, aborted runs, flagged rows, inline
   UI widgets, and truncated notices) stay at full reading contrast (`text-ink`,
   `1.6` leading). Once newer visible agent prose supersedes earlier mid-turn
   tool commentary, that superseded commentary transitions smoothly in place
   (`--duration-slow` / `--ease-out-quart`, respecting Reduced Motion, with zero
   layout shift and monotonic dimming on `blockquote`/`del`) to `text-ink-dim`
   while keeping real `<a href>` links in `accent`, `$skill` tokens in
   `tokenCommand`, and refusals/errors unmuted (`--lo-danger` for refusals and
   `<TranscriptNotice level="error" />` for settled errors).
3. **What the agent did.** One line per action. Quiet `text-body-sm` (14px,
   matching user and agent message size) sans-serif in `--lo-activity-ink`
   (OKLab canvas-mixed `ink-dim` — 95% light / 85% dark — clearing WCAG AA
   >= 4.5:1 on canvas, surface, and sunken across all 59 palettes at
   Standard/Strong/High contrast presets and on canvas/sunken across all five
   presets, with Window Glass keeping full `--lo-ink-dim`), with an
   `ink-disabled` inline chevron that lifts to `ink-dim` (and label/elapsed/
   media clause to `ink-muted`) on hover/focus. Enough to answer "what is it
   doing?" at a glance and to audit afterwards.
4. **How it did it** — code, stdout, logs, diffs. Behind a disclosure. Available
   in one click, never shown by default.
5. **Internal reasoning** — the `thinking` field, plus `reflection` and `plan`
   turns. Hidden by default. This is the agent talking to itself, and showing it
   at prose weight is the single biggest reason the app reads as technical.

**Rules that fall out of the hierarchy:**

- A completed action is **one line**. Not a card, not a bordered panel, not a
  header with an icon tile.
- **Above one line per action there is one unified condensed tool-group bar
  (`TurnSummary`).** Rather than competing `<TraceFold>` and `<TurnSummary>`
  tiers, every contiguous work span condenses immediately from row #1 into a
  single quiet, borderless `text-body-sm` (14px, matching message size) full-width
  `min-h-8` (32px) interactive row (`-mx-2 w-[calc(100%+1rem)] px-2 py-1.5
  rounded-md hover:bg-row-hover-surface`) with quiet `--lo-activity-ink` resting
  text (lifting to `ink-muted` on hover/focus) and an `ink-disabled` inline
  trailing chevron (`ChevronRight` ⇄ `ChevronDown` right beside the label/elapsed
  time, lifting to `ink-dim` on hover/focus, never pinned to the far edge) and no
  bottom hairline rule, or wall-clock timestamp. The only leading icon is a small
  site favicon when an active browser call or recent web target supplies one; the
  bar otherwise has no leading icon. While active, the
  bar displays the
  current tool's intent or a concise running / composing / waiting phrase.
  Between tools it keeps the latest real intent from that span; `Thinking`
  is the fallback when there is no intent to keep. Both the pre-trace line
  and the disclosure use the same `<IntentShimmer>` sweep and row spacing;
  only the disclosure has a chevron. The bar adds a
  live 1Hz elapsed working duration between the intent and the inline chevron
  once the active group has worked for at least 10 seconds (`ACTIVE_ELAPSED_REVEAL_S`).
  Once a segment settles inside a still-active turn (e.g. behind a pinned row or
  mid-turn note while the tail continues working), it drops shimmer and live
  elapsed time and may keep its dimmed latest intent until the turn finishes.
  Once the turn itself completes, every tool bar switches cleanly to a dimmed
  past-tense summary (`Worked for <duration>`, a past-tense 1–2 class sentence,
  or `Worked · <N> steps` — never a present-participle `-ing` intent on a
  finished turn, never a multi-bucket tool-count laundry list, and never a
  `· N failed` tally), while preserving the full chronological intent list, step
  count, and duration in the hover tooltip. Receipt-only bars keep their noun
  labels (`Message from <name>`, `Peer messages · 3`, `Wake`, `Job result`).
  Individual monitors use `Monitor update` and the watch name when known.
  Consecutive tool-group bars use at most 8px of slot padding; prose and
  notices keep their usual block spacing. A wake clock belongs to the actual
  receipt in the expanded details, not a standalone transcript row.
  Expanding a bar reveals flat activities inside a quiet left-railed body
  (`ms-1 border-s border-hairline ps-3`), not a second layer of groups.
  Each action or receipt uses the same muted sans label and inline trailing
  chevron inside and outside that body. One click opens its own details;
  an activity with nothing more to show is a static line without a chevron. Streaming
  assistant prose always pins visibly outside collapsed bars, and a lone opening
  receipt with no preceding user row, no closing answer, and no older rows stays
  uncondensed inline so its verdict or request remains readable while any
  following tools condense cleanly beneath it. The redundant `Worked for … · N
  actions` foot caption stands down when a sole pre-answer bar already
  summarizes the turn. The bar is a VIEW: it hides rows in place and never
  reorders them, keeping `applyLiveSeed`/`withTimeOrder` intact.
- **A clock is an anchor, not a footer on every update.** User stamps are
  unchanged. Keep a final response's stamp for a user-request handover
  (including a durable answered Ask), substantial prose (240 letters or digits
  apart from reply and Markdown transport), or when at least five minutes or a
  local-day boundary separate it from the last painted clock. The first eligible
  timed response in loaded history can anchor it. A folded or filtered receipt
  does not spend a clock. This is presentation only: it never elects a turn's
  answer, changes the fold, or treats lengthy tool narration as a final response.
  Keep exact, localized time in the message's context menu. Where a stamp or a
  work caption is needed, Copy / Speak / Fork share that compact line without
  setting its height. Otherwise a single bare actions trigger lives in the
  trailing gutter, revealed by hover or focus and visible on touch; its popover
  keeps the full actions and exact time, without reserving any line at rest.
- **The answer's own mark is an opt-in setting, default off (#665; revised after
  #708).** The turn's elected answer (`closesTurn`: the last response cycle's
  close, never a post-dispose status reply) can hang a vertical rule in the
  gutter, controlled by the backend key `display.turn_answer_rail` (bool, default
  false; read fail-closed, so only an explicit `true` draws it and an older backend
  that does not carry the key draws none). It shipped always-on as a 2px `ink-dim`
  rule with 6px of padding, and the operator's report (2026-09-30) was that it
  looked ugly and cramped; the answer is already identified by the turn foot and
  the bars condensed above it, so the mark is a preference and not chrome. When
  on, it is a 1px `hairline` (the decorative-rule role: it owes being seen, which
  the `turn answer rail` PERCEPTIBLE row asserts on `canvas`, and no 3:1 floor)
  with 12px of inner padding. The negative margin is exactly rule plus padding, so
  the prose box is where it is with the rail off: no layout shift and no second
  MEASURE, which is what this section's "one left rail" rule governs. Stated
  precisely, the rule itself is ink 13px left of the column edge, hanging in the
  scroller's gutter - a hung mark, not a second edge for the text to resolve
  against - and it is the one mark on the row that neither the ledger nor the bars
  share. No card and no ground, as this section forbids. `data-turn-answer` is set
  from the election alone, in both states.
- **A full edit or write diff uses the transcript scroll.** The activity itself
  is the disclosure: open to the first lines with the clicked header in view
  when space permits. Show all recorded inline rows at natural height, or one
  bounded archive page with sticky navigation. No nested vertical scroll.
- **Other detail blocks are capped at `min(320px, 40vh)`, not at a flat 320.**
  Machine text in the transcript — code and stdout share the treatment — opens
  behind the row's own disclosure, and an open block that fills the scroller
  pushes its own row off-screen. Measured on the AFTER set: at 1380x900 the
  transcript is 692 and 320 is 46% of it, which is right; at 800x600 it is
  **360**, so a flat 320 would take 89% of the reader's window for one detail.
  The `vh` half is what honours both. The block's own scroll and the `N more
  lines` footer stay, so nothing is unreachable at the short end.
- Prefer the activity’s actual intent over a raw command or output. Without an
  intent, use a localized verb and identifying object. Keep monospace for actual
  machine payloads in the expansion, not the activity label.
- Warnings and errors explain the problem without a category slug. Show the
  actionable sentence or a precise summary; keep full diagnostics one click
  away. Put remedies outside the disclosure. On a writable local chat, quota
  recovery opens the existing model picker or prepares an editable failover
  question. It never sends a message or changes settings on its own.
- Prefer one disclosure idiom app-wide. Two competing expand/collapse patterns
  is a bug, not a style choice.
- Never show a spinner and a trace line for the same action; the line's own
  state carries it.
- **One liveness element per turn, and it is the working line.** A turn that is
  in flight but has produced nothing yet says so once, on the aggregate line at
  the foot of the transcript — never additionally as a row in the answer's own
  register. The line's ladder (`thinking`, `composing N calls`, `running …`,
  `responding`) already names every such state. Desktop's admitted wait and
  held reconnect work use the same presentation, but transport loading and
  a blocking reader gate are not agent work. A record with no content in it
  paints nothing. This mirrors the TUI, which has one `WorkingBlock` and no
  per-message equivalent.
- **A row may only claim a position it can justify, and a finished conversation
  ends at its own last row.** Rows are placed by the time they carry, never by
  the moment the reader happened to see them: a replayed or seeded row the seed
  can attribute — one naming a call or a message — and that states no truthful
  time of its own is not painted at the reader's arrival, and nothing is appended
  under a conversation that has already answered. Where
  the row is already on screen, a late frame settles it in place rather than
  moving it. The failure this rule exists for is the one reported on 2026-09-15:
  a finished session whose lowest rows were `wait`/`bash` ledger lines from the
  previous morning, carrying the reader's own clock and painted under the answer.
  Implementation and evidence: `applyLiveSeed` / `withTimeOrder` in
  `transcript-reducer.ts`, `scripts/seed-placement.test.mjs`, and the
  before/after pair under `docs/evidence/chat-stale-seed-order/`.
- **Agent output shares the tool rows' edges.** Prose and the ledger are two
  registers of one turn and resolve against the same row content box, so they
  take one left rail and one right edge. Agent prose therefore carries **no
  reading cap and no centring** — the reading aside belongs to the user card,
  whose narrower width inside the shared measure is what makes a user turn read
  as an aside and the agent's answer read as the document. A cap on the answer
  puts a second left edge in the column, which reads as a mistake rather than as
  a decision. **The user card is an aside by its own width, not by a cap on its
  text**: the prose inside the card fills it and follows it as a reply quote
  widens it. Sent files and picture thumbnails wrap above the card on the same
  trailing edge, with an 8px gap. They never widen the card; attachment-only
  turns have no empty card. A measure on the text instead of on the box leaves
  the words centre-constrained inside a wider card, with equal slack on each
  side — an operator report from 2026-09-16.
  **If a reading measure is ever wanted back on agent output, it must narrow
  the whole row content box — prose and the ledger together, i.e. the shared
  `CHAT_MEASURE` container — never `max-width` on `.lo-markdown` alone.**
  Narrowing prose by itself re-creates the two rails this rule removes.
  **The operator restored the pre-redesign measure on 2026-09-26 (PR #534): the
  measure is 900px again, on their own report against the 640px redesign** —
  whether a wide conversation reads better than a narrow one here is the
  operator's call on their own product, and this document records the override
  rather than arguing it. **A follow-up narrowed it one step, to 810px (exactly
  10%), on the operator's "narrow the constraint a bit, maybe by around 10%";
  the step's own measurement lives beside the value in `styles/index.css` and
  in `docs/evidence/chat-measure/`.** The 640 measurement is KEPT, because it is what an
  override of the override would need: measured at the body step (14px SFNS, a
  700-character sample), 640 carries 101 characters per line on average and 104
  at worst, against 146/146 at 900; the board's own worst reference is 108
  (Cursor 3) and the chat-first products sit at 62–87; 680 lands exactly on the
  board's worst case and 760 is past it; and 640 is the widest column that fits
  at 800x600 with the collapsed 56px sidebar and 24px gutters. Reinstating 640
  means re-reading that measurement against the frames of the day, not
  re-arguing it from memory. What does NOT change is the rule this number
  serves: the cap is on the shared row content box — prose, the ledger, the
  user block and the composer together (`CHAT_MEASURE`) — never `max-width` on
  `.lo-markdown` alone.
  Cost, recorded, under the 640 measure (the trade a future narrowing re-opens):
  101 characters is still wider than Claude.ai (76) and Zed (87), which carry
  no tables or diffs in the answer. If fresh AFTER frames at that measure ever
  show the table wrapping badly, the token moves to 680 and nothing else
  changes.
- A security notice is **retrospective** — it records that a risk was reviewed
  and averted. It must not be styled as a prompt, because nothing consumes a
  response to it.

---

### Live internal receipt episodes

A positively typed incoming peer, hub note, wake, monitor or background
completion and its contiguous private actions may condense into the existing
summary while the turn is still being written. This does not lower the
three-action fold threshold or reclassify unanswered human work merely because
a peer arrives.

**When an episode may condense.** Only on settled work: an answer already
precedes it in the run, or it holds two or more receipts. An episode that opens
the run's content with a single receipt PAINTS, whatever its type: the bar would
replace the reader's only content (a failed job's verdict, a peer's request, a
wake's prompt), and a failed `job_result` is `level: "info"`, so the bar label
would not say which way it went. The check reads settled answers and counted
receipts, never a row's text. The Desktop working line can disclose one
ordinary completed job in the user's still-active turn, not an opening or
settled receipt, a failed verdict, or a file or media outcome.

**One bar.** While the turn thinks, a live episode condenses into ONE compact
bar and yields to an ordinary (non-episode) bar already standing in the run, so
the settled turn's own bar stays the same element. A reader who has opened the
live episode keeps it open: their expansion outranks the bar count. At
settlement the episode's own bar and its single announcement appear. A settled
episode followed by a live one still shows two bars (one settled, one live):
yielding to a fellow episode left the second episode's rows loose.

**What the bar says.** Compact is presentation, not completion: no success
check or finished `Took` clause while active. Reuse the actual working phase and
its producer clock; never label time since a receipt as time spent thinking.
With no phase anchor, leave the existing footer clock intact. A bar counts only
the rows it contains (receipts separately from actions); a head-cut span states
`N+` with no duration. The printed receipt count and the announced count are the
same figure.

**What stays outside.** User prose (including future/empty streaming rows),
questions, errors and actual image/video/file owners remain outside. Media
produced after the last settled answer before the first receipt stays inline;
media a settled bar already owns keeps that bar. Final-owned files/frames do not
close just because an ambient internal bar closes. Expansion belongs to the
reader across append/settlement; paging identity transfer requires complete
bounded canonical-ID overlap, never labels.

## 8. Voice

Full treatment in the kit's `voice.md`. The rules that bite hardest in an app:

- **Say what happens, and on whose machine.** Name the files, the code, the
  computer. Describe events, not capabilities.
- **No jargon noun where an everyday noun works.** "Executing Code" is an
  implementation detail narrated at a reader who wants to know whether the thing
  helped them.
- **Every claim checkable, or cut.** No adjective doing a verb's job.
- **Errors say what happened, what it means, and what to do** — in that order,
  in the user's terms. An error that only quotes an exception is unfinished.
- **No emojis**, anywhere: UI copy, code, comments, commit messages.
- Write copy in sentence case — buttons, headings, menu items, labels. Title
  Case is a marketing register and it makes a tool shout. The [Shared inset
  group labels](#shared-inset-chat-workspace) use uppercase presentation only;
  their translation strings are unchanged.

  **The one carve-out, and why it is not a precedent.** A *value chip* that
  prints a named setting beside the model's own name — the composer's reasoning
  effort, `Auto` / `High` / `Low` — is Title Case. It is a value slot, not a
  label: it sits in the same row as the model chip, which reads `Auto` for the
  router, and a lowercase `high` beside it reads as a raw wire token rather than
  the name of a setting. The rule above governs PROSE and CHROME (buttons,
  headings, menu items); a machine value the owner selected is neither. This is
  scoped to that chip and its picker, and it is an operator-directed decision
  (2026-09-21) rather than a general licence — do not extend Title Case to
  labels, prose or headings on its strength. §4's monospace-for-machine-voice
  rule still holds for the value *as rendered in the chip*, which keeps its
  mono face; casing does not change that it is a value. (The `/effort` picker's
  row labels are `text-body-sm`, san-serif, as every picker row is — the casing
  is the same, the face is the host row's, not the value's.) A deliberately
  mixed-case rung is left as the wire spells it — `xHigh`, the token
  `/effort xhigh` accepts — rather than inventing a spelling the command does
  not use.

### Implementation traps

Three defects this system has already produced, each of which looked fine.

**`cn` is not optional.** Route every `className` through `cn` from
`@shared/lib/utils`. It registers our custom scales with `tailwind-merge`,
which otherwise classifies the type steps (`text-body`, `text-meta`, ...) as
*text colours* and puts them in the same conflict group as `text-ink` and
`text-ink-muted`. One of the pair is then dropped **silently**:
`twMerge("text-ink text-body-sm")` returned `"text-body-sm"`. The component
still looks right, because colour inherits from `body` — until it renders on a
ground where the inherited colour is wrong, at which point it looks like a
theme bug in a file nobody edited.

**Tailwind v4 namespaces are not guessable.** `duration-*` utilities generate
from `--transition-duration-*`, not from `--duration-*`. A token in the wrong
namespace compiles to nothing at all — no error, no warning, the utility simply
never appears and the element animates at Tailwind's stock 150ms. If a utility
seems not to apply, check that it exists in the compiled CSS before assuming
the value is wrong.

**MUI wins cascade fights during the migration, and specificity is not the
reason.** Emotion injects its styles *unlayered*, and an unlayered declaration
beats a layered one no matter how specific the layered one is. Tailwind's
utilities and this app's base rules are all layered. So a rule authored in
`@layer base` loses to `MuiButtonBase`'s `outline: 0` even at higher
specificity - and it loses in the most confusing possible way, applying its
`outline-width` and `outline-color` while `outline-style` stays `none`, so the
values are visible in devtools and nothing paints.

A rule that must beat MUI has to be **unlayered** (see the focus ring at the
bottom of `styles/index.css`), or carry `!important`. The `html` prefix is
still needed on top of that, to beat `.MuiButtonBase-root` on specificity once
both are unlayered.

This section previously said the `html` prefix alone was sufficient. It is not,
and that error is why the app shipped for a while with no keyboard focus ring
at all: the rule was correct, layered, and silently inert. Two further lessons
are worth keeping from that one bug. **Verify a global rule in a browser, in
the app** - not in Storybook, which renders a `<CssBaseline/>` the app does not
and therefore had a focus ring the product lacked. And **a verification surface
that differs from the product will eventually certify a defect**; when they
disagree, fix the surface first.

---

## 9. Adding something new

A short checklist, in the order that catches problems earliest.

1. Is there an existing primitive in `shared/components/ui/`? Use it. A second
   button implementation is a defect.
2. Name **roles**, never colours. If you are reaching for a hex, the system is
   missing a role — add it to the contract rather than working around it.
3. Pick radius and spacing from the ramps. Nothing off-ramp.
4. Does it need a boundary at all? If removing it loses no information, remove
   it. If it is the sole boundary of a control, it is `border-control`.
5. Does it need a shadow? Almost certainly not — take the next ground.
6. Check keyboard: focus visible, reachable, and not trapped.
7. Check reduced motion, and check the state the animation is supposed to leave
   things in when it never runs.
8. Run `pnpm check-themes`. If you added a component with its own fill and
   border, add it to `CONTROLS` in the contrast script.
9. Screenshot it in `localOperatorLight` and `localOperatorDark` at minimum. The
   light themes are where contrast defects hide.

### Feature surface specs

Read the matching surface contract before modifying these blended-inset routes
or shared editors:

- [Library](./design/library.md) *(target design spec, incoming)* —
  blended-inset gallery shell, editorial `@container` masonry cards, rich
  additive preview tiers, compact list view, blended detail viewer, collapsible
  Info drawer, and LRU/query performance budget.
- [Markdown WYSIWYG editor](./design/wysiwyg-editor.md) *(target design spec,
  incoming)* — shared full-bleed editor contract across Library Detail, Right
  Canvas, and Settings System Prompt, including clickable inline gutters,
  unified floating `SelectionBubbleToolbar`, `/` `SlashCommandMenu`, editorial
  typography, and preserved source-guard invariants.
- [Notifications](./design/notifications.md) *(shipped)* — borderless
  Notifications layout shipped in `v0.72.0` (`#2303`) with follow-up text-only
  `Esc` hint polish (`#2306`) on `main`, locked `40px` toolbar, `0px` LTR/RTL
  spine alignment, recessed `From` metadata card, narrow sticky header geometry,
  and inert `aria-disabled` `:active` suppression.

### Disclosure

**The chevron swaps, it never rotates.** `ChevronRight` collapsed,
`ChevronDown` expanded, 14px, `text-ink-dim`. Rotation is a transition on a
toggle, and § Motion reserves transitions for entrances.

The canonical implementation is `@shared/components/ui/disclosure`. Import it.

Three places legitimately cannot: `canvas-variables-viewer` and
`chat-settings` both place action buttons as *siblings* of the trigger, and a
button nested in a button is not markup a browser can resolve. Reimplementing
the trigger is allowed there; reinventing the signal is not.

`chat-sidebar` is the third, for the same reason and one specific action: the
Active chats header carries the bulk read receipt beside its trigger, because
the alternative is one hit area for two acts — clearing the pile AND collapsing
the group under it — on an acknowledgement nothing can withdraw. The signal is
not reinvented there either: same chevron swap, same `data-chat-row` stamp, so
the header keeps its place in the arrow walk.

This rule exists because the codebase reached three disclosure idioms, two of
them carrying comments that each declared themselves "the app's one disclosure
idiom" - and they disagreed. The cause was structural: the canonical component
was buried in `features/chat/components/trace/`, so no other feature could
import it even when its author wanted to. A shared idiom has to live in the
shared layer or it is not one.

### A view that is not the newest one

States where the app is showing something other than the owner's current
answer, and each has one idiom because inventing a second at the call site is
how a system ends up with two ways to say the same thing.

**One loading indicator for every wait on a conversation** (operator,
2026-11-11, superseding the caption-only rule that stood here). Four cases show
a conversation that is still arriving, and all four render the same element,
`ConversationLoadingIndicator` (`features/chat/canonical/conversation-loading-indicator.tsx`),
with a different label:

| Case | Where it mounts | Label |
|---|---|---|
| Cold open: no rows painted, the first page owed | the content column, where the rows will land | `Loading conversation…` |
| Revalidate: rows painted, the newest edge not yet confirmed | the transcript's foot slot (`data-lo-stale-caption`) | `Checking for new messages…` |
| Older page: an earlier page in flight | the older-history slot's busy Button | `Loading earlier messages…` |
| Remote: a peer's conversation whose history is not proven yet | whichever of the three slots above is waiting | `Syncing from your other device…` |

The mark is the shared `Spinner` at `sm` (16px): an `accent` arc turning on a
`border-control` ring, the one indeterminate-progress shape this app has, drawn
here with a **2px** ring (`border-2`) at the same 16px border-box, so no
geometry moves. `sm`'s own 1px ring left the light-theme arc as a few accent
pixels — measured from frames, 2.96:1 at its weakest angle, under the 3:1
non-text floor — and a still frame read as an empty grey circle, the sidebar's
idle-session status circle rather than work in progress. It
replaced a pulsing `accent` dot (design review round 1, D-M1) because a small
green dot beside a line of text reads as **presence** — online, connected — not
as work in progress, which is exactly the "doesn't read as loading" the operator
reported. Under reduced motion the global duration cap ends `spin` on its
identity keyframe, so ring and arc stay painted as a static mark; forced colours
repaint the ring `CanvasText` and the arc `Highlight` so the arc survives the
border flattening. It is `aria-hidden`, beside a visible label at
`text-meta text-ink-muted`, sentence case, trailing ellipsis. `ink-muted` is one
step above the `ink-dim` the old caption used.

The label sits in a pill: `rounded-full bg-accent/10 px-2`. The tint is the
`accent` role at an alpha (`LOADING_PILL_ALPHA`, pinned in
`theme-engine/contract-tables.mjs` and read back from the component by
`pnpm check-themes`), so it follows the theme and, on window glass, tints what is
behind it instead of painting an opaque patch. No border, no shadow — it is a
statement in the flow, not a floating surface. The contract asserts `ink-muted`
at 4.5:1 on the pill's composite over `canvas`, `surface`, `elevated` and
`accentWash` (the hovered older-history Button the `older` case sits in) in every
palette (worst 4.92:1, kanagawaLotus on `accentWash`, then 5.40:1 on its
`canvas`; `localOperatorLight` 6.70:1 and `localOperatorDark` 6.31:1 at their
weakest grounds).

**The spinner sits beside the pill, not in it**, in the same flex row and gap so
the two read as one unit. Inside, the ring's `border-control` track would sit on
the tint and lose the 3:1 the contract holds it to on every plain ground: 2.77:1
on rosePineDawn over `canvas`, 2.99:1 on `localOperatorLight`, eight palettes
under on `canvas` and five on `surface` — and no alpha fixes it (4 % still
leaves rosePineDawn at 2.98:1, against 3.13:1 bare). On the slot's own ground the
spinner keeps every existing row. In its own
slot it is an `<output>`, named `Loading conversation` only in the cold case
(over painted rows that name would contradict the screen, so the label alone
is the status); inside the older-history Button it drops the live region,
because that slot's sr-only announcer already says the same words. `Reconnecting` is a transport statement, not a load, and
keeps its own `text-body-sm text-ink-dim` line.

**It never changes its slot's box.** Every case mounts into a slot that is
already reserved: the foot slot's status row is a fixed `h-8` (32px) row
under `GAP.item` (`mt-3`, 12px) or `GAP.turn` (`mt-8`, 32px) above a user tail,
with the scroller's `pb-4` (16px) intact below — one box shared by idle,
revalidating and working for a given tail row, never `-mb-4 h-4` eating the
bottom inset. The indicator's line box is one natural `text-meta` line
(`0.8125rem` x `1.38` = 17.94px at default scale, the 16px spinner centred
beside it, and the pill has no vertical padding — only `px-2`, and no forced
`leading-4`); any live todo list at the foot flows above that status row
rather than sharing its height. The older-history slot is a fixed `h-7`
in every arm; the cold indicator stands where the rows will land, in a pane
that holds nothing else. A label change between consecutive loading states of
one slot (cold to remote when the placement fact arrives) re-renders the same
element in place — no `key`, no remount — so the spinner's rotation does not restart.

**Rows are never treated.** A stale paint — rows read back from this window's
own memory while the snapshot is still in flight — stays at full `ink`. No
dimming, no scrim, and **no opacity**, which is banned as a state signal here
for the reason § 6 gives: it is unreadable on some grounds and invisible on
others. The indicator is removed in the same commit as the reconciled rows, so
the two never disagree — and on a cached return it is held back for its first
half-second (below), and never painted at all when the newest page settles first.

The revalidate indicator lives in the transcript's FOOT slot, the row reserved
at the newest edge of the scroller. Not at the oldest edge: inside a
bottom-anchored `flex-col-reverse` scroller the first child renders thousands of
pixels above the fold on the transcripts a cache exists for (measured at
1280x600 on a 36-row stale transcript, top -2028 in a 560px pane), so the state
was indistinguishable from a live one. Not above the scroller either, which is
where it was hoisted to: a row that exists only while the paint is cached
changes the scroller's height when it goes (33.4px, measured), and a stale
paint now PAINTS at once, so that move happens in front of the reader. The foot
slot exists for every conversation with rows, so the indicator's arrival and
removal move nothing. The trade: a reader who scrolls up through the cached
rows during the snapshot wait (median 0.96 s) scrolls it off screen. The
older-history slot is reserved empty while the paint is cached for the same
reason (`OlderHistorySlotReserve`).

**A cached return is quiet for its first half-second.** The revalidate label is
held back `STALE_INDICATOR_DELAY_MS = 500`
(`features/chat/canonical/use-stale-indicator-hold.ts`) once rows are already
painted, so a return that catches up first never shows it at all. The
operator reported the opposite behaviour (2026-11-12: "when i switch between
team bridge and session, it has some sort of loading mechanism to load
conversation? looks like it always does this"): the rows were readable in the
switch's first frame and the indicator still flashed on all 60 measured returns.
The constant is the bound between two measured waits. On the mock daemon the
authoritative snapshot landed a median of 165 ms after the paint (p90 300 ms,
max 434 ms, n=60), inside the hold's 500 ms, so quick returns there paint no
loader at all. Real use is slower: this app's own snapshot wait is a median of
0.96 s (p90 1.9 s, 283 settled opens, `transcript-pane.ts`'s retired-hold note),
and one machine's open-trace log of 294 settled opens puts the same wait at a
median of about 1.3 s (p90 3.2 s, max 13 s) — a different trace of the same
wait, not the same sample. On waits like those the hold hides nothing: the
label appears about 500 ms after the click and stays until the newest rows land.
So the constant sits above the mock's whole distribution and below both real
medians — no loader on a quick return, and on a real page a label that still
says the view is a cache rather than looking settled when it is not. The slot
and its fixed `h-8` status row are reserved either way, so the label's arrival
and its removal move nothing. The cold and remote variants are never held: a cold open has no
rows to be quiet about, and a peer's unproven history is not readable yet, so
that wait IS the sync.

The hold's limit is stated rather than implied. A snapshot that lands 500-650 ms
after the click blinks the label rather than hiding it: the design sweep measured
38 ms visible at a 500 ms landing, 69–132 ms at 540 ms, ~190 ms at 650 ms and
~340 ms at 800 ms. Holding is the minority case on a real machine: both real
medians above sit past the constant, so the trade it makes is the measured one
— no flash on the quick returns on the mock daemon, and, on the slow ones, a
caption that stays for as long as the wait lasts.

**A cached paint carries one liveness bit.** When a turn was running at unmount,
the paint records that fact beside the rows — the flag only: the in-flight rows
are still dropped on write, because a cached streaming row can never advance. A
return to that conversation therefore paints the working line from its first
frame instead of idle chrome for the length of the revalidate, and the snapshot
— the only authority — keeps or withdraws the claim in the commit that replaces
the rows. The carried claim reads `thinking` with its number withheld (a number
counted from the viewer's arrival would name a phase that began earlier) until
the snapshot dates it, and a reader who leaves again before the snapshot lands
carries the claim forward. The working line and the newest-edge check are independent: a live turn
does not prove the view is current. They share the reserved row. Below a 481px
chat column, the check beside a working line keeps its spinner and makes its
label screen-reader-only. When the activity is already in a disclosure above,
the full label still fits in the foot. The same delay covers the cached paint
and any outstanding latest-page repair: opening the event stream or receiving
a partial snapshot cannot clear it. Reading older messages scrolls this row off
screen by design. The flag is presentation only, and the composer is
where its account stops: in a return's first frames the idle placeholder and
the stop affordance still read the live turn (`chat-page.tsx`'s `turnAlive`)
until the snapshot lands. That is a disclosed gap, because seeding those would
change send mode and the interrupt path from a cached claim; a prompt sent
before the snapshot lands is sent as a new turn rather than as a steer. That
gap is pre-existing and is not widened here.

**A scrolled-up return lands where it left.** The paint carries the reader's
place in the same entry as the rows: pinned, or the id of the row they were
looking at plus its offset from the scrollport's top — never a `scrollTop`,
which is a position in a content length the reconcile changes. The transcript
records it in a layout cleanup, the last moment the scroller is still
measurable, and `writePaint` carries the value forward because its own write
runs in the passive cleanup that follows; the seeded mount restores it in its
layout phase, so the first painted frame of the return is already the reader's
place. A row the transcript no longer holds is a missing anchor, and the tail is
the honest fallback rather than a guess at the nearest neighbour. A reader who
left at the tail is already home, so the return stays pinned and nothing moves.
The geometry claim this paragraph rests on — painted rows move 1 px or less on a
return — holds at widths of ~1380 px and up. At the 800 px minimum width the
first paint reflows before the reader can act on it: rows move up to 96 px at
roughly 25 ms and 4 px at the snapshot. That reflow is pre-existing and
identical on the base commit, and this change does not address it.

**A loading state is not an empty state.** "There are no messages" is a claim
about the conversation, and making it before the transcript resolves is how the
app once flashed "no messages yet" at a populated chat. While a conversation is
being fetched and nothing has been painted, the pane shows the cold indicator.
Never a skeleton **over** painted rows, and never the empty state — the
indicator is the honest shape of not knowing.

**Chat attention.** The default order is **Pinned → Unread → Running →
Today → Yesterday → This week → Older**. Omit empty sections. While **Unread**
is shown, conversations with open queued questions lead that section, once,
even when pinned or running. Place them above optional tag folders, without
changing the dedicated Tag view. Keep the pin order and work or approval mark.
On the last answer or expiry, restore the usual pin, running, unread or date
placement. Otherwise pins and live work keep their place. A reply to a person
or an explicit agent callout belongs in Unread; ordinary automation does not.
Later background work neither bumps an unread answer nor replaces its read
target. The Created basis still uses birth.

Only a named, unread reply to a person earns the trailing **6px dot** and
one spoken “unread”. An ambient completion or legacy status alone is not
proof of a reply. Use the active theme’s `accent`, including for pinned and
working rows, with **8px** before the dot and no empty slot on read rows.
Keep it outside the hover fade. No title weight change, row tint, glow or
motion. A queued question uses an `ink-muted` question bubble and count, even after reading.
A question alone does not draw a dot. A blocking approval uses a `warning`
shield, so even identical theme colours cannot disguise a gate as a queued
question. A failure owns the `danger` glyph until work or a gate displaces
it; then the dot carries the unread state independently. In forced colours
use system ink. Graphics owe ≥3:1 and text ≥4.5:1 at rest, hover and selection.

Opening a row, including the selected row, reads the reply it showed once
the conversation is live, even if the reply has scrolled away. Passive views
still need a visible result. A later reply needs its own receipt. An explicit
notice can promote a row but never draws a chat dot. Opening the conversation
also retires that exact promotion in this window once the visit succeeds,
even without a reply. A later notice promotes again. The notice itself stays
unread until read in Notifications; the row menu still opens those updates.
Opening never answers a question. The bulk action names and counts only
message receipts, keeps its count at compact widths, and explains where to
read agent updates. Hiding **Unread** restores the usual pin, running or date
placement; it does not hide those chats.

When a read moves a conversation between sections, retain its selection and
keyboard focus by ID. Preserve the row under a stationary pointer through
incidental refreshes, even if a new priority row displaces the last row on a
full page. Count a held row only once. Scrolling or a new gesture takes precedence.

**A conversation this machine does not have.** One sentence, its meaning, and
the way out: `This conversation is no longer on this machine.` / `It was
deleted, or it belongs to a machine this app is not connected to.` / `Start a
new chat`. Nothing about that pane may contradict it — no "Start of
conversation" over a transcript that is simply this window's own memory, no
footer timestamp under a conversation that is gone, and the composer says
`This conversation is gone` rather than `Agent is busy`, which was a false
statement about a session that does not exist. A composer that REFUSES input
STEPS COLOUR (`read-only:text-ink-disabled`, § 6) rather than fading, because
otherwise the only signal is `cursor: not-allowed` after the user has already
typed. It refuses with `readOnly` and not `disabled`, because a disabled control
cannot refuse a keystroke without also dropping the reader's place in it: the box
keeps FOCUS and the insertion position, and the words the reader was in the
middle of stay readable, selectable and copyable — the retrieval a disabled box
made impossible in the one state that also tells them the conversation is gone.
The pane's own sentence for the state is tied to the box
(`aria-describedby`), because the placeholder that states it is painted only
while the box is empty, which is not the state this exists for. Claim focus and
retrieval here; the visible proof of the state is the colour step and the focus
ring, because a painted caret is not available as evidence of it (measured — the
refused box's frames are pixel-identical over 840 ms, and moving the insertion
point inside a focused read-only textarea changes 0 px against 137 px in the
editable one, and a frame cannot separate `read-only` from a window that is not
active).

**A burst is one banner, and its click is the catalogue.** When several
completions land in one tick the backend caps the per-tick banners and publishes
one digest frame naming the count. The app raises that one banner and the click
lands on the CATALOGUE, not on a member: a digest names several conversations,
so any single destination is the wrong answer to "which one did I click".
Rendered from the frame's own `burst_count`, never from its title — the strings
are the backend's, and routing on them would send a re-worded digest somewhere
arbitrary.
