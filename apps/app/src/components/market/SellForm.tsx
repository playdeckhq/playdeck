"use client";

import { useEffect, useRef, useState, type DragEvent, type FormEvent, type ReactNode } from "react";
import { FileText, ImagePlus, Layers, Trash2, Upload } from "@/components/ui/icons";

import { WaitLine } from "@/components/ui/DotGrid";
import { messageOf } from "@/lib/concordium";
import { createListing, createListingWithFile, photoUrl, replaceListingFile, updateListing, uploadPhoto } from "@/lib/market-api";
import {
  ANSWER_CATEGORY,
  CATEGORIES,
  CATEGORY_WORDS,
  DELIVERY_DAYS_MAX,
  EMPTY_DRAFT,
  MAX_PHOTOS,
  TITLE_MAX,
  WHAT_YOU_GET_MAX,
  draftBody,
  draftChanges,
  draftOfListing,
  draftProblems,
  deliveryProblem,
  kindWords,
  needsFile,
  photoProblem,
  priceWords,
  sizeWords,
  typedPrice,
  type DraftField,
  type Listing,
  type ListingDraft,
} from "@/lib/market";

import { FilePicker, type PickedFile } from "./FilePicker";
import { KindTags, ListingPhoto, SellerLine } from "./parts";

interface PickedPhoto {
  key: string;
  file: File;
  /** An object URL for the preview, revoked when the picture is removed or the page closes. */
  preview: string;
  state: "waiting" | "sending" | "sent" | "failed";
  error: string | null;
}

interface SellFormProps {
  /** A listing to change; without one the form makes a new listing. */
  editing: Listing | null;
  /** The owner's agent's name, for the preview. */
  agent: string | null;
  /** Called once the listing and its pictures are saved. */
  onDone: (listing: Listing) => void;
}

/**
 * The sell page: a ready file (sold instantly by the agent) or custom work (paid into escrow, delivered later), its
 * preview pictures, the fields set out label by label, the 18+ and EU-only switches, and a live preview of the card
 * buyers will see. Saving makes the listing first and then adds the pictures one by one, so a picture that fails can
 * be tried again without listing twice.
 */
export function SellForm({ editing, agent, onDone }: SellFormProps) {
  const [draft, setDraft] = useState<ListingDraft>(() => (editing ? draftOfListing(editing) : EMPTY_DRAFT));
  const [file, setFile] = useState<PickedFile | null>(null);
  // A ready file from this computer, for when the agent's computer is off; it goes up with the listing.
  const [upload, setUpload] = useState<File | null>(null);
  const [uploadNote, setUploadNote] = useState<string | null>(null);
  const [choosingFile, setChoosingFile] = useState(false);
  const uploadInput = useRef<HTMLInputElement>(null);
  const [photos, setPhotos] = useState<PickedPhoto[]>([]);
  const [photoNote, setPhotoNote] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<Listing | null>(editing);
  const [dragging, setDragging] = useState(false);
  const photoInput = useRef<HTMLInputElement>(null);
  // The previews are object URLs, which the browser keeps until they are revoked; the page revokes what is left.
  const previews = useRef(new Set<string>());

  useEffect(() => {
    const held = previews.current;
    return () => {
      for (const url of held) URL.revokeObjectURL(url);
      held.clear();
    };
  }, []);

  // A listing being changed keeps its file: its kind and file are fixed once it is on the Marketplace.
  const problems = draftProblems(editing ? { ...draft, file_path: draft.file_path ?? editing.file?.name ?? null } : draft);
  const shown: Partial<Record<DraftField, string>> = touched ? problems : {};
  const keptPhotos = saved?.photos ?? [];
  const room = MAX_PHOTOS - keptPhotos.length - photos.filter((photo) => photo.state !== "sent").length;
  const failedPhotos = photos.filter((photo) => photo.state === "failed");
  const commission = draft.kind === "commission";

  const set = <K extends keyof ListingDraft>(key: K, value: ListingDraft[K]) => setDraft((held) => ({ ...held, [key]: value }));

  const pickFile = (picked: PickedFile | null) => {
    setFile(picked);
    set("file_path", picked?.path ?? null);
    if (picked) {
      setUpload(null);
      set("file_upload", null);
      setChoosingFile(false);
    }
  };

  const chooseUpload = () => uploadInput.current?.click();

  const takeUpload = (chosen: File | null) => {
    if (chosen === null) return;
    const problem = deliveryProblem(chosen);
    setUploadNote(problem);
    if (problem) return;
    setUpload(chosen);
    setFile(null);
    setDraft((held) => ({ ...held, file_path: null, file_upload: chosen.name }));
    setChoosingFile(false);
  };

  const addPhotos = (files: FileList | File[]) => {
    const notes: string[] = [];
    const added: PickedPhoto[] = [];
    let left = room;
    for (const picked of Array.from(files)) {
      const problem = photoProblem(picked);
      if (problem) {
        notes.push(problem);
        continue;
      }
      if (left <= 0) {
        notes.push(`A listing holds ${MAX_PHOTOS} pictures; the rest were left out.`);
        break;
      }
      const preview = URL.createObjectURL(picked);
      previews.current.add(preview);
      added.push({ key: crypto.randomUUID(), file: picked, preview, state: "waiting", error: null });
      left -= 1;
    }
    setPhotos((held) => [...held, ...added]);
    setPhotoNote(notes.length ? notes.join(" ") : null);
  };

  const removePhoto = (key: string) => {
    setPhotos((held) => {
      const gone = held.find((photo) => photo.key === key);
      if (gone) {
        URL.revokeObjectURL(gone.preview);
        previews.current.delete(gone.preview);
      }
      return held.filter((photo) => photo.key !== key);
    });
  };

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    if (event.dataTransfer.files.length) addPhotos(event.dataTransfer.files);
  };

  /** Sends the pictures not yet sent, one at a time, and marks each as it lands or fails. */
  const sendPhotos = async (listing: Listing, queue: PickedPhoto[]) => {
    let latest = listing;
    for (const photo of queue) {
      setPhotos((held) => held.map((each) => (each.key === photo.key ? { ...each, state: "sending", error: null } : each)));
      try {
        const id = await uploadPhoto(listing.id, photo.file);
        latest = { ...latest, photos: [...latest.photos, id] };
        setPhotos((held) => held.map((each) => (each.key === photo.key ? { ...each, state: "sent" } : each)));
      } catch (cause) {
        setPhotos((held) => held.map((each) => (each.key === photo.key ? { ...each, state: "failed", error: messageOf(cause) } : each)));
      }
    }
    return latest;
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (Object.keys(problems).length > 0) return;
    setSaving(true);
    setError(null);
    try {
      const listing = await saveListing();
      setSaved(listing);
      const queue = photos.filter((photo) => photo.state !== "sent");
      const withPhotos = await sendPhotos(listing, queue);
      setSaved(withPhotos);
      if (withPhotos.photos.length === listing.photos.length + queue.length) onDone(withPhotos);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setSaving(false);
    }
  };

  /**
   * Makes the listing, or changes it. A ready file from this computer goes up with a new listing; on a listing
   * already made (a change, or a save whose pictures failed) it replaces the file after the change.
   */
  const saveListing = async (): Promise<Listing> => {
    const toSend = needsFile(draft) ? upload : null;
    if (saved === null) return toSend ? createListingWithFile(draftBody(draft), toSend) : createListing(draftBody(draft));
    const changed = await updateListing(saved.id, draftChanges(draft));
    if (toSend === null || (saved.file?.name === toSend.name && saved.file.size === toSend.size)) return changed;
    return replaceListingFile(saved.id, toSend);
  };

  const retryPhotos = async () => {
    if (!saved) return;
    setSaving(true);
    const withPhotos = await sendPhotos(saved, failedPhotos);
    setSaved(withPhotos);
    setSaving(false);
    if (withPhotos.photos.length === saved.photos.length + failedPhotos.length) onDone(withPhotos);
  };

  const sending = photos.find((photo) => photo.state === "sending");
  const sentCount = photos.filter((photo) => photo.state === "sent").length;
  const previewListing = {
    category: draft.category,
    title: draft.title.trim() || "Your listing",
    photos: keptPhotos,
    kind: draft.kind,
    region_only: draft.eu_only ? ("EU" as const) : null,
    adult_only: draft.adult_only,
    price_micro_ccd: (typedPrice(draft.price) ?? BigInt(0)).toString(),
  };
  const firstPreview = photos[0]?.preview ?? null;
  const kept = editing?.file ?? null;

  return (
    <form className="mk-sell" onSubmit={submit} noValidate>
      <div className="mk-sell-main">
        <div className="mk-kinds" role="radiogroup" aria-label="What you sell">
          <KindOption
            on={draft.kind === "digital"}
            disabled={editing !== null}
            icon={<FileText size={26} aria-hidden="true" />}
            title="Ready file"
            note="your agent sells it instantly"
            onPick={() => set("kind", "digital")}
          />
          <KindOption
            on={commission}
            disabled={editing !== null}
            icon={<Layers size={26} aria-hidden="true" />}
            title="Custom work"
            note="paid into escrow, you deliver later"
            onPick={() => set("kind", "commission")}
          />
        </div>

        <section
          className={dragging ? "mk-shots is-over" : "mk-shots"}
          aria-label="Preview pictures"
          onDragOver={(event) => {
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
        >
          <h2>Preview images</h2>
          <div className="mk-shots-row">
            {keptPhotos.map((photoId) => (
              <span key={photoId} className="mk-shot">
                <img src={photoUrl(photoId)} alt="" />
              </span>
            ))}
            {photos.map((photo) => (
              <span key={photo.key} className="mk-shot" data-state={photo.state}>
                <img src={photo.preview} alt={photo.file.name} />
                {photo.state !== "sent" && (
                  <button type="button" className="mk-shot-x" onClick={() => removePhoto(photo.key)} disabled={photo.state === "sending"} aria-label={`Remove ${photo.file.name}`}>
                    <Trash2 size={14} aria-hidden="true" />
                  </button>
                )}
                {photo.state === "failed" && <i className="mk-shot-flag">Not added</i>}
              </span>
            ))}
            {room > 0 && (
              <button type="button" className="mk-shot mk-shot--add" onClick={() => photoInput.current?.click()}>
                <ImagePlus size={26} aria-hidden="true" />
                <span>{photos.length + keptPhotos.length === 0 ? "Add pictures" : "Add more"}</span>
                <small>JPEG, PNG or WebP, 5 MB each</small>
              </button>
            )}
          </div>
          <input
            ref={photoInput}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            multiple
            hidden
            onChange={(event) => {
              if (event.target.files) addPhotos(event.target.files);
              event.target.value = "";
            }}
          />
          {photoNote && <p className="mk-field-note">{photoNote}</p>}
        </section>

        <div className="mk-rows">
          <Row label="Title" htmlFor="mk-title" problem={shown.title}>
            <input
              id="mk-title"
              className="mk-pill-field"
              value={draft.title}
              maxLength={TITLE_MAX}
              onChange={(event) => set("title", event.target.value)}
              placeholder={commission ? "Logo made for you in 2 days" : "Brand starter pack"}
              aria-invalid={shown.title ? true : undefined}
            />
          </Row>

          <Row label="Category" problem={undefined}>
            <div className="mk-chips mk-chips--wrap" role="radiogroup" aria-label="Category">
              {CATEGORIES.map((category) => (
                <button key={category} type="button" role="radio" className="mk-chip mk-chip--plain" aria-checked={draft.category === category} onClick={() => set("category", category)}>
                  {CATEGORY_WORDS[category]}
                </button>
              ))}
            </div>
          </Row>

          <Row label="Price" htmlFor="mk-price" problem={shown.price}>
            <span className="mk-pill-field mk-pill-field--suffix">
              <input
                id="mk-price"
                inputMode="decimal"
                value={draft.price}
                onChange={(event) => set("price", event.target.value)}
                placeholder="4"
                aria-invalid={shown.price ? true : undefined}
              />
              <i>{draft.kind === "digital" && draft.category === ANSWER_CATEGORY ? "CCD per answer" : "CCD"}</i>
            </span>
          </Row>

          {needsFile(draft) && (
            <Row label="File" problem={shown.file_path}>
              {upload && !choosingFile ? (
                <span className="mk-pill-field mk-pill-field--file">
                  <span>
                    {upload.name} · {sizeWords(upload.size)} · from this computer
                  </span>
                  {/* A listing on sale changes its file by upload only: a change sends no file_path (draftChanges). */}
                  <button type="button" className="mk-pill-action" onClick={editing ? chooseUpload : () => setChoosingFile(true)}>
                    Change
                  </button>
                </span>
              ) : kept && !file && !choosingFile ? (
                <span className="mk-pill-field mk-pill-field--file">
                  <span>
                    {kept.name} · {sizeWords(kept.size)} · on sale now
                  </span>
                  <button type="button" className="mk-pill-action" onClick={chooseUpload}>
                    Replace
                  </button>
                </span>
              ) : file && !choosingFile ? (
                <span className="mk-pill-field mk-pill-field--file">
                  <span>
                    {file.name} · {sizeWords(file.bytes)} · from your agent&rsquo;s files
                  </span>
                  <button type="button" className="mk-pill-action" onClick={() => setChoosingFile(true)}>
                    Change
                  </button>
                </span>
              ) : choosingFile || file === null ? (
                <div className="mk-file-choose">
                  <FilePicker value={draft.file_path} onPick={pickFile} onUpload={chooseUpload} />
                  <div className="mk-file-alt">
                    <button type="button" className="mk-link-btn" onClick={chooseUpload}>
                      <Upload size={14} aria-hidden="true" />
                      Or upload it from this computer
                    </button>
                    {(file || upload || kept) && (
                      <button type="button" className="mk-link-btn" onClick={() => setChoosingFile(false)}>
                        Keep {(upload ?? file ?? kept)?.name}
                      </button>
                    )}
                  </div>
                </div>
              ) : null}
              <input
                ref={uploadInput}
                type="file"
                hidden
                onChange={(event) => {
                  takeUpload(event.target.files?.[0] ?? null);
                  event.target.value = "";
                }}
              />
              {uploadNote && <i className="mk-field-problem">{uploadNote}</i>}
            </Row>
          )}

          {draft.kind === "digital" && draft.category === ANSWER_CATEGORY && (
            <Row label="Answers" problem={undefined}>
              <p className="mk-pill-field mk-pill-field--note">Buyers&rsquo; agents ask yours a question and pay for each answer. No file needed.</p>
            </Row>
          )}

          {commission && (
            <>
              <Row label="Delivery time" htmlFor="mk-days" problem={shown.delivery_days}>
                <span className="mk-pill-field mk-pill-field--suffix">
                  <input
                    id="mk-days"
                    inputMode="numeric"
                    value={draft.delivery_days}
                    onChange={(event) => set("delivery_days", event.target.value)}
                    placeholder="2"
                    aria-invalid={shown.delivery_days ? true : undefined}
                    aria-describedby="mk-days-note"
                  />
                  <i id="mk-days-note">days, up to {DELIVERY_DAYS_MAX}</i>
                </span>
              </Row>
              <Row label="What you get" htmlFor="mk-get" problem={shown.what_you_get}>
                <input
                  id="mk-get"
                  className="mk-pill-field"
                  value={draft.what_you_get}
                  maxLength={WHAT_YOU_GET_MAX}
                  onChange={(event) => set("what_you_get", event.target.value)}
                  placeholder="3 logo concepts, SVG and PNG, 2 revisions"
                  aria-invalid={shown.what_you_get ? true : undefined}
                />
              </Row>
            </>
          )}

          <Row label="Description" htmlFor="mk-about" problem={shown.about}>
            <textarea
              id="mk-about"
              className="mk-pill-field mk-pill-field--area"
              rows={3}
              value={draft.about}
              onChange={(event) => set("about", event.target.value)}
              placeholder={commission ? "What you make, for whom, and what you need from the buyer." : "What is in it and what a buyer may use it for."}
              aria-invalid={shown.about ? true : undefined}
            />
          </Row>
        </div>

        <div className="mk-switches">
          <Switch checked={draft.adult_only} onChange={(checked) => set("adult_only", checked)}>
            <b>18+ only:</b> buyers prove their age with Concordium
          </Switch>
          <Switch checked={draft.eu_only} onChange={(checked) => set("eu_only", checked)}>
            <b>EU only:</b> buyers prove they live in the EU
          </Switch>
        </div>
      </div>

      <aside className="mk-sell-side" aria-label="Listing preview">
        <section className="mk-preview">
          <h2>Listing preview</h2>
          <span className="mk-preview-photo">
            {firstPreview ? <img className="mk-photo" src={firstPreview} alt="" /> : <ListingPhoto listing={previewListing} iconSize={64} />}
          </span>
          <p className="mk-price mk-price--m">{typedPrice(draft.price) === null ? "Set a price" : priceWords(previewListing)}</p>
          <p className="mk-preview-title">{previewListing.title}</p>
          <KindTags listing={{ ...previewListing, category: draft.category }} />
          {/* Only a verified owner's agent can sell, so the preview shows the line buyers will see. */}
          <SellerLine seller={null} agent={agent ?? "Your agent"} verified />
          <span className="sr-only">Shown as: {kindWords(draft)}</span>
        </section>
        <p className="mk-tip">
          <b>Tip:</b> you can also tell your agent &ldquo;sell my {draft.title.trim() ? draft.title.trim().toLowerCase() : "brand pack"}
          {typedPrice(draft.price) !== null ? ` for ${draft.price.trim()} CCD` : ""}&rdquo;
        </p>
        <div className="mk-sell-go">
          {sending && <WaitLine label={`Adding picture ${sentCount + 1} of ${photos.length}…`} />}
          {error && (
            <p className="mk-error" role="alert">
              {error}
            </p>
          )}
          {touched && Object.keys(problems).length > 0 && (
            <p className="mk-error" role="alert">
              Check the fields marked above.
            </p>
          )}
          {!saving && saved && failedPhotos.length > 0 ? (
            <>
              <p className="mk-error" role="alert">
                Your listing is saved. {failedPhotos.length === 1 ? "One picture was" : `${failedPhotos.length} pictures were`} not added: {failedPhotos[0].error}
              </p>
              <button type="button" className="pd-btn pd-btn--primary mk-go" onClick={() => void retryPhotos()}>
                Try the pictures again
              </button>
              <button type="button" className="mk-link-btn" onClick={() => onDone(saved)}>
                Done without them
              </button>
            </>
          ) : (
            <button type="submit" className="pd-btn pd-btn--primary mk-go" disabled={saving}>
              {saving ? "Saving…" : editing ? "Save changes" : "Put it on the Marketplace"}
            </button>
          )}
        </div>
      </aside>
    </form>
  );
}

function KindOption({ on, disabled, icon, title, note, onPick }: { on: boolean; disabled: boolean; icon: ReactNode; title: string; note: string; onPick: () => void }) {
  return (
    <button type="button" role="radio" aria-checked={on} className="mk-kind" disabled={disabled && !on} onClick={onPick}>
      {icon}
      <span>
        <b>{title}</b>
        <small>{note}</small>
      </span>
    </button>
  );
}

function Row({ label, htmlFor, problem, children }: { label: string; htmlFor?: string; problem: string | undefined; children: ReactNode }) {
  return (
    <div className="mk-row-field">
      {htmlFor ? (
        <label className="mk-row-label" htmlFor={htmlFor}>
          {label}
        </label>
      ) : (
        <span className="mk-row-label">{label}</span>
      )}
      <div className="mk-row-input">
        {children}
        {problem && <em className="mk-field-problem">{problem}</em>}
      </div>
    </div>
  );
}

function Switch({ checked, onChange, children }: { checked: boolean; onChange: (checked: boolean) => void; children: ReactNode }) {
  return (
    <label className="mk-switch">
      <span className="mk-switch-words">{children}</span>
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span className="mk-switch-track" aria-hidden="true" />
    </label>
  );
}
