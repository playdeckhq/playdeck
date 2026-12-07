"use client";

import { useEffect, useMemo, useState } from "react";
import { Brush, Camera, Dices, Glasses, Hand, Palette, Scissors, Shirt, Smile } from "@/components/ui/icons";
import { createAvatar } from "@dicebear/core";
import { notionists } from "@dicebear/collection";

// Builds a drawn face part by part ("Notionists" by Zoish, CC0, the set the website uses). Each button steps one
// part to its next look; the dice picks a whole new face.

type Options = notionists.Options;
type Choice<K extends keyof Options> = NonNullable<Options[K]> extends readonly (infer T)[] ? T : never;

// Notionists names most parts "variant01", "variant02" and so on.
const variants = <T extends string>(count: number) =>
  Array.from({ length: count }, (_, i) => `variant${String(i + 1).padStart(2, "0")}` as T);

// The counts are the variants the Notionists set ships with (its schema, version 9). `null` is "none".
const HAIR: Choice<"hair">[] = [...variants<Choice<"hair">>(63), "hat"];
const GLASSES: (Choice<"glasses"> | null)[] = [null, ...variants<Choice<"glasses">>(11)];
const BEARD: (Choice<"beard"> | null)[] = [null, ...variants<Choice<"beard">>(12)];
const BODY = variants<Choice<"body">>(25);
const GESTURE: (Choice<"gesture"> | null)[] = [
  null, "hand", "handPhone", "ok", "point", "waveLongArm", "waveLongArms", "okLongArm", "pointLongArm",
];
// The same soft backgrounds the website's portraits sit on.
export const TINTS = ["dfe6ff", "ffe3d4", "d8f1e3", "fde8c4", "e8dcf8", "ffdde5", "d5edf7", "e6ecce", "f5dff0", "f2e2d2"];
const EYES = variants<Choice<"eyes">>(5);
const BROWS = variants<Choice<"brows">>(13);
const LIPS = variants<Choice<"lips">>(30);
const NOSE = variants<Choice<"nose">>(20);

interface Look {
  hair: number;
  glasses: number;
  beard: number;
  body: number;
  gesture: number;
  tint: number;
  eyes: number;
  brows: number;
  lips: number;
  nose: number;
}

type Part = "hair" | "face" | "glasses" | "beard" | "body" | "gesture" | "tint";

const PARTS: { part: Part; label: string; icon: typeof Scissors }[] = [
  { part: "hair", label: "Hair", icon: Scissors },
  { part: "face", label: "Face", icon: Smile },
  { part: "glasses", label: "Glasses", icon: Glasses },
  { part: "beard", label: "Beard", icon: Brush },
  { part: "body", label: "Outfit", icon: Shirt },
  { part: "gesture", label: "Hands", icon: Hand },
  { part: "tint", label: "Colour", icon: Palette },
];

const START: Look = { hair: 39, glasses: 0, beard: 0, body: 4, gesture: 6, tint: 2, eyes: 0, brows: 2, lips: 4, nose: 3 };

const pick = (length: number) => Math.floor(Math.random() * length);

function randomLook(): Look {
  // Glasses, a beard and a gesture each turn up on about a third of faces, so a roll is not always busy.
  const sometimes = (length: number) => (Math.random() < 0.35 ? 1 + pick(length - 1) : 0);
  return {
    hair: pick(HAIR.length),
    glasses: sometimes(GLASSES.length),
    beard: sometimes(BEARD.length),
    body: pick(BODY.length),
    gesture: sometimes(GESTURE.length),
    tint: pick(TINTS.length),
    eyes: pick(EYES.length),
    brows: pick(BROWS.length),
    lips: pick(LIPS.length),
    nose: pick(NOSE.length),
  };
}

function drawn(look: Look): string {
  const glasses = GLASSES[look.glasses];
  const beard = BEARD[look.beard];
  const gesture = GESTURE[look.gesture];
  return createAvatar(notionists, {
    seed: "playdeck",
    hair: [HAIR[look.hair]],
    eyes: [EYES[look.eyes]],
    brows: [BROWS[look.brows]],
    lips: [LIPS[look.lips]],
    nose: [NOSE[look.nose]],
    body: [BODY[look.body]],
    glasses: [glasses ?? "variant01"],
    glassesProbability: glasses ? 100 : 0,
    beard: [beard ?? "variant01"],
    beardProbability: beard ? 100 : 0,
    gesture: [gesture ?? "hand"],
    gestureProbability: gesture ? 100 : 0,
    bodyIconProbability: 0,
    backgroundColor: [TINTS[look.tint]],
  }).toDataUri();
}

interface FaceMakerProps {
  /** A photo the person already has (from LinkedIn or the sign-in provider), offered instead of a drawn face. */
  photo?: string;
  /** Called with the picture to save: the photo, or the drawn face as a data URI. */
  onChange: (src: string) => void;
}

export function FaceMaker({ photo, onChange }: FaceMakerProps) {
  const [look, setLook] = useState<Look>(START);
  const [usePhoto, setUsePhoto] = useState(Boolean(photo));
  // Bumped on every change so the portrait replays its small pop and the person sees what moved.
  const [beat, setBeat] = useState(0);
  const face = useMemo(() => drawn(look), [look]);
  const shown = usePhoto && photo ? photo : face;

  useEffect(() => onChange(shown), [shown, onChange]);

  const step = (part: Part) => {
    setUsePhoto(false);
    setBeat((b) => b + 1);
    setLook((l) => {
      const next = (i: number, length: number) => (i + 1) % length;
      switch (part) {
        case "hair":
          return { ...l, hair: next(l.hair, HAIR.length) };
        case "face":
          return { ...l, eyes: pick(EYES.length), brows: pick(BROWS.length), lips: pick(LIPS.length), nose: pick(NOSE.length) };
        case "glasses":
          return { ...l, glasses: next(l.glasses, GLASSES.length) };
        case "beard":
          return { ...l, beard: next(l.beard, BEARD.length) };
        case "body":
          return { ...l, body: next(l.body, BODY.length) };
        case "gesture":
          return { ...l, gesture: next(l.gesture, GESTURE.length) };
        case "tint":
          return { ...l, tint: next(l.tint, TINTS.length) };
      }
    });
  };

  const roll = () => {
    setUsePhoto(false);
    setBeat((b) => b + 1);
    setLook(randomLook());
  };

  return (
    <div className="face-maker">
      <div className="face-maker-stage">
        <img key={beat} className="face-maker-face" src={shown} alt="Your picture" width={112} height={112} />
        <button type="button" className="face-maker-roll" onClick={roll} aria-label="New random face">
          <Dices size={18} aria-hidden="true" />
        </button>
      </div>
      <div className="face-maker-parts" role="group" aria-label="Change one part of the face">
        {PARTS.map(({ part, label, icon: Icon }) => (
          <button key={part} type="button" onClick={() => step(part)}>
            <Icon size={15} aria-hidden="true" />
            {label}
          </button>
        ))}
        {photo && (
          <button
            type="button"
            className={usePhoto ? "is-on" : undefined}
            aria-pressed={usePhoto}
            onClick={() => {
              setUsePhoto(true);
              setBeat((b) => b + 1);
            }}
          >
            <Camera size={15} aria-hidden="true" />
            My photo
          </button>
        )}
      </div>
    </div>
  );
}
