package app.poppy.ops;

import android.app.Activity;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaPlayer;
import android.media.MediaRecorder;
import android.util.Base64;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;
import org.json.JSONObject;

final class NativeWorkerAudio {
    private final Activity activity;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final ExecutorService recorderIo = Executors.newSingleThreadExecutor();
    private MediaPlayer player;
    private File audioFile;
    private volatile boolean recording;
    private volatile int generation;

    NativeWorkerAudio(Activity activity) { this.activity = activity; }

    boolean isRecording() { return recording; }

    void finishRecording() { recording = false; }

    void speak(String text) {
        if (text == null || text.isEmpty()) return;
        stop();
        final int turn = generation;
        io.execute(() -> {
            File audio = null;
            try {
                if (turn != generation) return;
                String spoken = text.length() > 480 ? text.substring(0,480) : text;
                byte[] wav = request("tts", WorkerHome.object("text",spoken), 4*1024*1024);
                audio = File.createTempFile("poppy", ".wav", activity.getCacheDir());
                try (FileOutputStream out = new FileOutputStream(audio)) { out.write(wav); }
                final File ready = audio;
                activity.runOnUiThread(() -> play(ready,turn));
            } catch (Exception error) {
                if (audio != null) audio.delete();
            }
        });
    }

    private void play(File file, int turn) {
        if (turn != generation || activity.isDestroyed()) { file.delete(); return; }
        try {
            audioFile = file;
            player = new MediaPlayer();
            player.setDataSource(file.getAbsolutePath());
            player.setOnPreparedListener(MediaPlayer::start);
            player.setOnCompletionListener(value -> releasePlayer());
            player.setOnErrorListener((value, what, extra) -> { releasePlayer(); return true; });
            player.prepareAsync();
        } catch (IOException error) { releasePlayer(); }
    }

    void listen(Consumer<String> onReply, Consumer<String> onError) {
        stop();
        final int turn = generation;
        recording = true;
        recorderIo.execute(() -> {
            AudioRecord recorder = null;
            try {
                final int rate = 16000;
                final int min = AudioRecord.getMinBufferSize(rate,AudioFormat.CHANNEL_IN_MONO,AudioFormat.ENCODING_PCM_16BIT);
                if (min < 0) throw new IOException("This phone could not start the microphone.");
                recorder = new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION,rate,
                        AudioFormat.CHANNEL_IN_MONO,AudioFormat.ENCODING_PCM_16BIT,Math.max(min,4096));
                if (recorder.getState() != AudioRecord.STATE_INITIALIZED) throw new IOException("Microphone unavailable.");
                if (turn != generation) return;
                recorder.startRecording();
                ByteArrayOutputStream pcm = new ByteArrayOutputStream();
                byte[] buffer = new byte[2048];
                long until = android.os.SystemClock.elapsedRealtime() + 16000;
                long lastSpeech = 0;
                long peakMeanEnergy = 0;
                while (recording && turn == generation && android.os.SystemClock.elapsedRealtime()<until) {
                    int count = recorder.read(buffer,0,buffer.length);
                    if (count < 0) throw new IOException("Could not record your reply.");
                    pcm.write(buffer,0,count);
                    long energy = 0;
                    int samples = 0;
                    for (int offset = 0; offset + 1 < count; offset += 4) {
                        int sample = (short) ((buffer[offset] & 0xff) | (buffer[offset + 1] << 8));
                        energy += (long) sample * sample;
                        samples++;
                    }
                    long now = android.os.SystemClock.elapsedRealtime();
                    if (samples > 0) {
                        long meanEnergy = energy / samples;
                        if (meanEnergy > peakMeanEnergy) peakMeanEnergy = meanEnergy;
                        if (meanEnergy > 460L * 460L) lastSpeech = now;
                    }
                    if (lastSpeech > 0 && now - lastSpeech > 720) break;
                }
                boolean manualStop = !recording;
                recorder.stop();
                recorder.release();
                recorder = null;
                if (turn != generation) return;
                recording = false;
                byte[] data = pcm.toByteArray();
                if (data.length < 4000 || (lastSpeech == 0 && (!manualStop || peakMeanEnergy < 2500L))) {
                    activity.runOnUiThread(() -> { if (turn == generation) onReply.accept(""); });
                    return;
                }
                ByteBuffer wav = ByteBuffer.allocate(44+data.length).order(ByteOrder.LITTLE_ENDIAN);
                wav.put("RIFF".getBytes(StandardCharsets.US_ASCII)).putInt(36+data.length);
                wav.put("WAVEfmt ".getBytes(StandardCharsets.US_ASCII)).putInt(16).putShort((short)1).putShort((short)1);
                wav.putInt(rate).putInt(rate*2).putShort((short)2).putShort((short)16);
                wav.put("data".getBytes(StandardCharsets.US_ASCII)).putInt(data.length).put(data);
                JSONObject body = WorkerHome.object("audio",Base64.encodeToString(wav.array(),Base64.NO_WRAP),"language","auto");
                byte[] output = request("stt",body,100000);
                String transcript = new JSONObject(new String(output,StandardCharsets.UTF_8)).optString("text").trim();
                activity.runOnUiThread(() -> { if (turn==generation) onReply.accept(transcript); });
            } catch (Exception error) {
                activity.runOnUiThread(() -> {
                    if (turn==generation) {
                        recording=false;
                        onError.accept(error.getMessage()==null?"Voice reply unavailable.":error.getMessage());
                    }
                });
            } finally { if (recorder != null) recorder.release(); }
        });
    }

    private byte[] request(String operation, JSONObject body, int limit) throws Exception {
        HttpURLConnection connection = (HttpURLConnection)new URL(BuildConfig.ORIGIN+"/api/poppy-public/voice/"+operation).openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(6500);
        connection.setReadTimeout(23000);
        connection.setRequestMethod("POST");
        connection.setRequestProperty("Content-Type","application/json");
        connection.setDoOutput(true);
        try {
            try (java.io.OutputStream out=connection.getOutputStream()) { out.write(body.toString().getBytes(StandardCharsets.UTF_8)); }
            if(connection.getResponseCode()!=200) throw new IOException("Gradium is temporarily unavailable. Use a typed reply.");
            try (InputStream in = connection.getInputStream(); ByteArrayOutputStream out=new ByteArrayOutputStream()) {
                byte[] bytes=new byte[4096];
                for(int len;(len=in.read(bytes))!=-1;) {
                    if(out.size()+len>limit) throw new IOException("Voice response too large.");
                    out.write(bytes,0,len);
                }
                return out.toByteArray();
            }
        } finally { connection.disconnect(); }
    }

    void stop() { generation++; recording=false; releasePlayer(); }
    void close() { stop(); recorderIo.shutdownNow(); io.shutdownNow(); }

    private void releasePlayer() {
        if(player!=null) { player.release(); player=null; }
        if(audioFile!=null) { audioFile.delete(); audioFile=null; }
    }
}
