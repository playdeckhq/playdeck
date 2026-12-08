"use client";

import { useRef, type KeyboardEvent, type Ref } from "react";
import { segmentsOf, type Token } from "@/lib/meeting-parse";

interface MeetingInputProps {
  value: string;
  tokens: Token[];
  onChange: (next: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  placeholder: string;
  readOnly?: boolean;
  autoFocus?: boolean;
  inputRef?: Ref<HTMLInputElement>;
}

const MAX_CHARS = 300;

/**
 * One line of text whose people, day, time and length are coloured as they are recognised. The input's own text is
 * transparent; a copy of it, cut into coloured pieces, sits exactly behind it. Colour and background only, never
 * padding or weight, so the copy keeps the input's letter widths and the caret stays on its letter.
 */
export function MeetingInput({ value, tokens, onChange, onKeyDown, placeholder, readOnly, autoFocus, inputRef }: MeetingInputProps) {
  const mirrorRef = useRef<HTMLDivElement>(null);
  const segments = segmentsOf(value, tokens);

  return (
    <div className="sch-input">
      <div className="sch-input-mirror" ref={mirrorRef} aria-hidden="true">
        {segments.map((segment, index) => (
          <span key={index} className={segment.kind ? `sch-tok sch-tok-${segment.kind}` : undefined}>
            {segment.text}
          </span>
        ))}
      </div>
      <input
        ref={inputRef}
        type="text"
        value={value}
        maxLength={MAX_CHARS}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onKeyDown}
        onScroll={(event) => {
          if (mirrorRef.current) mirrorRef.current.scrollLeft = event.currentTarget.scrollLeft;
        }}
        placeholder={placeholder}
        readOnly={readOnly}
        autoFocus={autoFocus}
        spellCheck={false}
        autoComplete="off"
        aria-label="Who, when and for how long"
      />
    </div>
  );
}
