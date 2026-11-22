import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

export const runtime = "nodejs";

const bodySchema = z.object({
  text: z.string().trim().min(1).max(500)
});

function pcmToWav(pcm: Buffer, sampleRate = 24000): Buffer {
  const headerSize = 44;
  const wav = Buffer.alloc(headerSize + pcm.length);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + pcm.length, 4);
  wav.write("WAVE", 8);
  wav.write("fmt ", 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(pcm.length, 40);
  pcm.copy(wav, headerSize);
  return wav;
}

export async function POST(request: NextRequest) {
  try {
    const apiKey = process.env.GEMINI_API_KEY || process.env.GeminiKey;
    if (!apiKey) {
      return NextResponse.json(
        { error: "A chave do Gemini não está configurada na Vercel." },
        { status: 500 }
      );
    }

    const parsed = bodySchema.safeParse(await request.json());
    if (!parsed.success) {
      return NextResponse.json({ error: "Texto inválido para reprodução." }, { status: 400 });
    }

    const { text } = parsed.data;
    const response = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey
        },
        body: JSON.stringify({
          contents: [{
            parts: [{
              text: "Speak the following text exactly as written. Use one consistent adult male voice, with a natural, friendly, clear General American English accent (United States). Avoid British pronunciation. Sound like a patient English conversation partner. Use a calm, unhurried teaching pace with natural pauses, clear articulation, and warm conversational intonation.\n\nText: " + text
            }]
          }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: "Puck" }
              }
            }
          }
        }),
        signal: AbortSignal.timeout(45000)
      }
    );

    if (!response.ok) {
      const details = await response.text();
      console.error("Gemini TTS error:", response.status, details.slice(0, 1000));
      if (response.status === 429) {
        return NextResponse.json(
          { error: "A cota gratuita de áudio do Gemini foi atingida temporariamente." },
          { status: 429 }
        );
      }
      return NextResponse.json(
        { error: "Não foi possível gerar o áudio agora." },
        { status: response.status >= 500 ? 503 : response.status }
      );
    }

    const data = await response.json();
    const audioPart = data.candidates?.[0]?.content?.parts?.find(
      (part: { inlineData?: { data?: string; mimeType?: string } }) => part.inlineData?.data
    );
    const audioBase64 = audioPart?.inlineData?.data;

    if (!audioBase64) {
      console.error("Gemini TTS did not return audio data.");
      return NextResponse.json({ error: "O Gemini não retornou o áudio." }, { status: 502 });
    }

    const pcm = Buffer.from(audioBase64, "base64");
    const wav = pcmToWav(pcm, 24000);

    return new NextResponse(new Uint8Array(wav), {
      status: 200,
      headers: {
        "Content-Type": "audio/wav",
        "Content-Length": String(wav.length),
        "Cache-Control": "private, max-age=31536000, immutable"
      }
    });
  } catch (error) {
    console.error("TTS route error:", error);
    return NextResponse.json(
      { error: "Falha ao preparar o áudio. Tente novamente." },
      { status: 500 }
    );
  }
}
