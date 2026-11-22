export type SpeechSpeed = "normal" | "slow";

const VOICE_NAME = "Puck";
const DB_NAME = "tirinhas-audio-cache";
const STORE_NAME = "audio";
const DB_VERSION = 1;

let currentAudio: HTMLAudioElement | null = null;
let currentObjectUrl: string | null = null;
let playbackToken = 0;

function openAudioDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "key" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function cacheKey(text: string): string {
  return `${VOICE_NAME}:en-US:${text.trim().toLowerCase()}`;
}

async function readCachedAudio(text: string): Promise<Blob | null> {
  try {
    const db = await openAudioDatabase();
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, "readonly");
      const request = transaction.objectStore(STORE_NAME).get(cacheKey(text));
      request.onsuccess = () => resolve(request.result?.blob ?? null);
      request.onerror = () => reject(request.error);
      transaction.oncomplete = () => db.close();
    });
  } catch {
    return null;
  }
}

async function saveCachedAudio(text: string, blob: Blob): Promise<void> {
  try {
    const db = await openAudioDatabase();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, "readwrite");
      transaction.objectStore(STORE_NAME).put({
        key: cacheKey(text),
        blob,
        savedAt: Date.now()
      });
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
    db.close();
  } catch {
    // Audio still plays even if this browser cannot store it.
  }
}

function getAmericanFallbackVoice(): SpeechSynthesisVoice | undefined {
  const voices = window.speechSynthesis.getVoices();
  const americanVoices = voices.filter((voice) =>
    voice.lang.toLowerCase() === "en-us" || voice.lang.toLowerCase().startsWith("en-us-")
  );
  const preferredNames = ["david", "guy", "mark", "christopher", "james", "thomas", "matthew"];
  return americanVoices.find((voice) =>
    preferredNames.some((name) => voice.name.toLowerCase().includes(name))
  ) ?? americanVoices[0];
}

function speakWithBrowser(text: string, speed: SpeechSpeed): void {
  if (!("speechSynthesis" in window)) return;
  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = "en-US";
  utterance.rate = speed === "slow" ? 0.75 : 1;
  utterance.pitch = 1;
  const voice = getAmericanFallbackVoice();
  if (voice) utterance.voice = voice;
  window.speechSynthesis.speak(utterance);
}

export async function speak(text: string, speed: SpeechSpeed = "slow"): Promise<void> {
  if (typeof window === "undefined" || !text.trim()) return;

  const token = ++playbackToken;
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  if (currentAudio) {
    currentAudio.pause();
    currentAudio.currentTime = 0;
  }
  if (currentObjectUrl) {
    URL.revokeObjectURL(currentObjectUrl);
    currentObjectUrl = null;
  }

  try {
    let blob = await readCachedAudio(text);
    if (token !== playbackToken) return;

    if (!blob) {
      const response = await fetch("/api/audio", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: text.trim() })
      });
      if (!response.ok) throw new Error(`TTS request failed: ${response.status}`);
      blob = await response.blob();
      if (token !== playbackToken) return;
      await saveCachedAudio(text, blob);
    }

    if (token !== playbackToken) return;
    const url = URL.createObjectURL(blob);
    currentObjectUrl = url;
    const audio = new Audio(url);
    currentAudio = audio;
    audio.playbackRate = speed === "slow" ? 0.75 : 1;
    audio.preservesPitch = true;
    audio.onended = () => {
      if (currentAudio === audio) currentAudio = null;
      if (currentObjectUrl === url) {
        URL.revokeObjectURL(url);
        currentObjectUrl = null;
      }
    };
    await audio.play();
  } catch (error) {
    if (token !== playbackToken) return;
    console.warn("Gemini TTS unavailable; using browser voice fallback.", error);
    speakWithBrowser(text, speed);
  }
}
