"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Check, ChevronDown, Moon, Sun, type IconComponent } from "@/components/ui/icons";

type Theme = "light" | "dark";

// app/layout.tsx reads the same key before the first paint, so a dark page does not flash light.
const STORAGE_KEY = "playdeck-theme";
const CHANGED = "playdeck-theme-changed";

const THEMES: { id: Theme; name: string; icon: IconComponent }[] = [
  { id: "light", name: "Light", icon: Sun },
  { id: "dark", name: "Dark", icon: Moon },
];

function storedTheme(): Theme {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "dark" ? "dark" : "light";
  } catch (error) {
    // Storage can be blocked (a private window, site data turned off). The page then keeps to light.
    console.warn("The saved theme could not be read.", error);
    return "light";
  }
}

function watchTheme(onChange: () => void): () => void {
  // "storage" comes from the app's other tabs; the second event is this tab's own choice.
  window.addEventListener("storage", onChange);
  window.addEventListener(CHANGED, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(CHANGED, onChange);
  };
}

function chooseTheme(theme: Theme): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, theme);
  } catch (error) {
    console.warn("The theme could not be saved, so it lasts for this visit only.", error);
  }
  document.documentElement.setAttribute("data-theme", theme);
  window.dispatchEvent(new Event(CHANGED));
}

/** The header's theme control: the mode in use, and a short menu to change it. */
export default function ThemeToggle() {
  // The server cannot know the saved theme and renders "light"; the browser corrects it as it takes over.
  const theme = useSyncExternalStore<Theme>(watchTheme, storedTheme, () => "light");
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !wrapRef.current?.contains(event.target)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const current = THEMES.find((option) => option.id === theme) ?? THEMES[0];
  const Mark = current.icon;

  return (
    <div className="theme-menu" ref={wrapRef}>
      <button
        ref={buttonRef}
        type="button"
        className="topbar-btn"
        onClick={() => setOpen((wasOpen) => !wasOpen)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Theme: ${current.name}`}
      >
        <Mark size={16} aria-hidden="true" />
        <span>{current.name}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <div className="theme-menu-list" role="menu" aria-label="Theme">
          {THEMES.map(({ id, name, icon: Icon }) => (
            <button
              key={id}
              type="button"
              role="menuitemradio"
              aria-checked={id === theme}
              onClick={() => {
                chooseTheme(id);
                setOpen(false);
                buttonRef.current?.focus();
              }}
            >
              <Icon size={15} aria-hidden="true" />
              {name}
              {id === theme && <Check size={14} aria-hidden="true" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
