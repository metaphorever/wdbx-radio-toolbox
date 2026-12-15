# Desqueal

Removes a steady electrical whine or squeal from radio-show recordings, such as the comb of tones that
gets into some WDBX archive recordings.

It's one self-contained web page: double-click `Desqueal.html` and it opens in your browser. Nothing is
uploaded anywhere. All the processing happens on your computer, and it works offline on Windows, Mac and Linux.

## How to use

1. Open `Desqueal.html` in Chrome or Edge (Firefox works too).
2. Drag one or more MP3 or WAV files onto the page.
3. It listens through each file twice (about 80 seconds for a 2-hour show) and reports the whine it found.
   The strip shows loudness (gray) and how much of the time the whine is there (red).
4. Press **Play preview** and flip between *Original*, *Cleaned* and *Removed only* while it plays.
   *Removed only* should sound like nothing but whine; if you can hear voice or music in it, something is off.
   Click anywhere on the strip to preview a different 20 seconds.
5. Pick a format under **Save as** (MP3 192 kbps by default; your choice is remembered), press
   **Save cleaned file…** and pick where to save. A 2-hour show takes about 3–4 minutes.
   With several files loaded, **Clean all…** asks for a folder once and saves them all there.

## What it does

**Listening.** It looks for narrow tones that stay at one exact pitch for a large part of the show.
Voices and instruments move around; a whine doesn't. Then it listens again with those tones blanked out,
to catch fainter side tones that were hiding right next to them.

**Cleaning.** It goes through in short overlapping slices (8192-point FFT, 75% overlap). Where the learned
tones stick out, it pulls just those narrow bands down to the level of the surrounding sound. The cut comes
in immediately and eases off over about a third of a second, so it doesn't flutter. Stretches where the
whine isn't detectable are left alone.

On the 8 June 2024 archive the whine is a comb of tones about 294 Hz apart, from about 5 to 16 kHz.
It is present under the whole broadcast. Automatic gain control somewhere in the chain turns it up by
about 35–40 dB whenever the announcer pauses, which is why it is so obvious in the talk sections.
Desqueal removes it wherever it can detect it, including the quieter whine under the music.
Music without the whine passes through unchanged.

## Output

- **MP3** at 128, 192, 256 or 320 kbps constant bitrate (192 kbps is about 85 MB per hour). Re-encoding
  an MP3 always loses a little quality, so pick a bitrate at or above the original's (WDBX archives are
  192 kbps). When an MP3 goes in and an MP3 comes out, its ID3 tags are copied over.
- **WAV**, 16-bit at the original sample rate: lossless, about 635 MB per hour.

## Settings

*Lowest / highest tone (Hz)*: the range searched for whine tones, 4000–16500 Hz by default.
Going below about 4 kHz risks catching parts of voices. Press *Re-listen* after changing them.

## Files

| Path | What it is |
| --- | --- |
| `Desqueal.html` | The program: one self-contained file, already built. Copy it anywhere. |
| `src/core.js` | The signal processing (tone detection and the cleaner). No dependencies. |
| `src/worker.js` | Decoding (MP3 via WebCodecs, WAV directly), the two passes, and writing the output. |
| `src/mp3enc.js` | A small loader for the LAME MP3 encoder. |
| `src/page.html` | The page and its UI. |
| `src/vendor/` | The LAME WebAssembly binary and its license. |
| `src/build.js` | Inlines everything into `Desqueal.html`. |

To change it, edit the files in `src/` and run `node src/build.js`. Node is needed only for that step.
`Desqueal.html` itself has no build step or server.

## Credits and licenses

MP3 encoding uses [LAME](https://lame.sourceforge.io), licensed under the GNU LGPL, compiled to
WebAssembly by the [wasm-media-encoders](https://github.com/arseneyr/wasm-media-encoders) project
(v0.7.0, MIT license; see `src/vendor/`). The unmodified `.wasm` is embedded in `Desqueal.html` as base64.
To use a different build, replace `src/vendor/lame-mp3.wasm` and rebuild.
