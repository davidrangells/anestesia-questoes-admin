import { Mark, mergeAttributes } from "@tiptap/core";

/**
 * Cores do comentário: <span class="destaque"> e <span class="alerta">.
 * O site e o app do aluno só reconhecem essas duas classes; a cor em si é definida em cada tela.
 */
export const TONES = ["destaque", "alerta"] as const;
export type Tone = (typeof TONES)[number];

export function toneOf(el: Element): Tone | null {
  return TONES.find((tone) => el.classList.contains(tone)) ?? null;
}

export const ToneMark = Mark.create({
  name: "tone",

  addAttributes() {
    return {
      tone: {
        default: "destaque",
        parseHTML: (el: HTMLElement) => toneOf(el),
        renderHTML: (attrs) => ({ class: attrs.tone }),
      },
    };
  },

  parseHTML() {
    return TONES.map((tone) => ({ tag: `span.${tone}` }));
  },

  renderHTML({ HTMLAttributes }) {
    return ["span", mergeAttributes(HTMLAttributes), 0];
  },
});
