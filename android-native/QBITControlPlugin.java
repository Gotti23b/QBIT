package com.gotti23b.qbit;

import android.content.ComponentName;
import android.app.DownloadManager;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioManager;
import android.net.Uri;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Environment;
import android.provider.Settings;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "QBITControl")
public class QBITControlPlugin extends Plugin {

    @PluginMethod
    public void getAppVersion(PluginCall call) {
        try {
            android.content.pm.PackageInfo info = getContext().getPackageManager()
                .getPackageInfo(getContext().getPackageName(), 0);
            JSObject result = new JSObject();
            result.put("version", info.versionName != null ? info.versionName : "0.0.0");
            result.put("versionCode", Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("No se pudo leer la versión instalada de QBIT Android.", error);
        }
    }

    @PluginMethod
    public void startBackgroundAgent(PluginCall call) {
        String deviceId = call.getString("deviceId", "");
        String accessToken = call.getString("accessToken", "");
        String refreshToken = call.getString("refreshToken", "");
        if (deviceId.isEmpty() || accessToken.isEmpty() || refreshToken.isEmpty()) { call.reject("Faltan los datos de sesión para iniciar el agente."); return; }
        try {
            if (Build.VERSION.SDK_INT >= 33 &&
                getContext().checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                getActivity().requestPermissions(new String[]{android.Manifest.permission.POST_NOTIFICATIONS}, 1541);
            }
            Intent intent = new Intent(getContext(), QBITBackgroundService.class);
            intent.putExtra("deviceId", deviceId); intent.putExtra("accessToken", accessToken); intent.putExtra("refreshToken", refreshToken);
            if (Build.VERSION.SDK_INT >= 26) getContext().startForegroundService(intent); else getContext().startService(intent);
            JSObject result = new JSObject(); result.put("enabled", true); result.put("message", "Agente de QBIT iniciado en segundo plano."); call.resolve(result);
        } catch (Exception error) { call.reject("No se pudo iniciar el agente en segundo plano.", error); }
    }

    @PluginMethod
    public void stopBackgroundAgent(PluginCall call) {
        try {
            Intent intent = new Intent(getContext(), QBITBackgroundService.class); intent.setAction("com.gotti23b.qbit.STOP_BACKGROUND_AGENT");
            getContext().startService(intent); JSObject result = new JSObject(); result.put("enabled", false); call.resolve(result);
        } catch (Exception error) { call.reject("No se pudo detener el agente en segundo plano.", error); }
    }

    @PluginMethod
    public void getBackgroundAgentStatus(PluginCall call) {
        JSObject result = new JSObject(); result.put("enabled", QBITBackgroundService.isEnabled(getContext())); call.resolve(result);
    }

    @PluginMethod
    public void downloadApk(PluginCall call) {
        String url = call.getString("url", "");
        String version = call.getString("version", "latest");
        try {
            Uri uri = Uri.parse(url);
            if (!"https".equalsIgnoreCase(uri.getScheme()) ||
                !"github.com".equalsIgnoreCase(uri.getHost()) ||
                !uri.getPath().contains("/releases/download/") ||
                !uri.getPath().toLowerCase().endsWith(".apk")) {
                call.reject("Solo se permiten APK publicadas en GitHub Releases.");
                return;
            }
            DownloadManager manager = (DownloadManager) getContext().getSystemService(Context.DOWNLOAD_SERVICE);
            if (manager == null) { call.reject("El gestor de descargas de Android no está disponible."); return; }
            String safeVersion = version.replaceAll("[^0-9A-Za-z.]+", "");
            DownloadManager.Request request = new DownloadManager.Request(uri);
            request.setTitle("QBIT Android v" + safeVersion);
            request.setDescription("Descargando QBIT. Al terminar, abrí la notificación para instalar.");
            request.setMimeType("application/vnd.android.package-archive");
            request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "QBIT-Android-v" + safeVersion + ".apk");
            long id = manager.enqueue(request);
            JSObject result = new JSObject();
            result.put("downloadId", id);
            result.put("message", "Descarga iniciada. Cuando termine, tocá la notificación de Android para abrir el instalador. La instalación siempre requiere confirmación del sistema.");
            call.resolve(result);
        } catch (Exception error) { call.reject("No se pudo iniciar la descarga de la APK.", error); }
    }

    // ── IA de QBIT Browser para Android ───────────────────────────────
    // QBIT Browser trae la IA integrada (ChatGPT, Gemini…). Se le pide la respuesta por su servicio
    // com.gotti23b.qbitbrowser.AI (Messenger). QBIT Browser solo atiende a esta app.
    private static final String BROWSER_PACKAGE = "com.gotti23b.qbitbrowser";
    private static final int BROWSER_MSG_ASK = 1, BROWSER_MSG_ANSWER = 2, BROWSER_MSG_DENIED = 9;

    @PluginMethod
    public void getBrowserAIStatus(PluginCall call) {
        JSObject result = new JSObject();
        try {
            android.content.pm.PackageInfo info = getContext().getPackageManager().getPackageInfo(BROWSER_PACKAGE, 0);
            result.put("installed", true);
            result.put("version", info.versionName);
        } catch (android.content.pm.PackageManager.NameNotFoundException missing) {
            result.put("installed", false);
        }
        call.resolve(result);
    }

    @PluginMethod
    public void askBrowserAI(PluginCall call) {
        String message = call.getString("message", "");
        if (message == null || message.trim().isEmpty()) { call.reject("La pregunta está vacía."); return; }
        final android.os.HandlerThread thread = new android.os.HandlerThread("qbit-browser-ai");
        thread.start();
        final android.os.Handler handler = new android.os.Handler(thread.getLooper());
        final java.util.concurrent.atomic.AtomicBoolean finished = new java.util.concurrent.atomic.AtomicBoolean(false);
        final android.content.ServiceConnection[] connection = new android.content.ServiceConnection[1];
        final Runnable cleanup = () -> {
            try { if (connection[0] != null) getContext().unbindService(connection[0]); } catch (Exception ignored) { }
            thread.quitSafely();
        };
        final android.os.Messenger replyTo = new android.os.Messenger(new android.os.Handler(thread.getLooper()) {
            @Override public void handleMessage(android.os.Message msg) {
                if (!finished.compareAndSet(false, true)) return;
                if (msg.what == BROWSER_MSG_DENIED) call.reject("QBIT Browser rechazó el pedido.");
                else if (msg.what == BROWSER_MSG_ANSWER) {
                    android.os.Bundle data = msg.getData();
                    if (data.getBoolean("ok")) {
                        JSObject result = new JSObject();
                        result.put("answer", data.getString("answer", ""));
                        result.put("provider", data.getString("provider", ""));
                        call.resolve(result);
                    } else call.reject(data.getString("error", "La IA de QBIT Browser no pudo responder."));
                }
                cleanup.run();
            }
        });
        connection[0] = new android.content.ServiceConnection() {
            @Override public void onServiceConnected(ComponentName name, android.os.IBinder binder) {
                try {
                    android.os.Message ask = android.os.Message.obtain(null, BROWSER_MSG_ASK);
                    android.os.Bundle data = new android.os.Bundle();
                    data.putString("message", message);
                    String provider = call.getString("provider", "");
                    if (provider != null && !provider.isEmpty()) data.putString("provider", provider);
                    data.putString("id", String.valueOf(System.currentTimeMillis()));
                    ask.setData(data);
                    ask.replyTo = replyTo;
                    new android.os.Messenger(binder).send(ask);
                } catch (Exception error) {
                    if (finished.compareAndSet(false, true)) { call.reject("No se pudo enviar la pregunta a QBIT Browser.", error); cleanup.run(); }
                }
            }
            @Override public void onServiceDisconnected(ComponentName name) {
                if (finished.compareAndSet(false, true)) { call.reject("QBIT Browser se cerró mientras respondía."); cleanup.run(); }
            }
        };
        Intent intent = new Intent("com.gotti23b.qbitbrowser.AI").setPackage(BROWSER_PACKAGE);
        boolean bound;
        try { bound = getContext().bindService(intent, connection[0], Context.BIND_AUTO_CREATE); }
        catch (SecurityException error) { bound = false; }
        if (!bound) {
            finished.set(true);
            connection[0] = null;
            thread.quitSafely();
            call.reject("No encontré QBIT Browser para Android. Instalalo desde https://github.com/Gotti23b/QBIT-Browser/releases/latest");
            return;
        }
        handler.postDelayed(() -> {
            if (finished.compareAndSet(false, true)) { call.reject("QBIT Browser no respondió a tiempo."); cleanup.run(); }
        }, 11 * 60 * 1000L);
    }

    @PluginMethod
    public void openBrowserApp(PluginCall call) {
        Intent launch = getContext().getPackageManager().getLaunchIntentForPackage(BROWSER_PACKAGE);
        if (launch == null) launch = new Intent(Intent.ACTION_VIEW, Uri.parse("https://github.com/Gotti23b/QBIT-Browser/releases/latest"));
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(launch);
        call.resolve();
    }

    @PluginMethod
    public void isAccessibilityEnabled(PluginCall call) {
        JSObject result = new JSObject();
        String enabled = Settings.Secure.getString(
            getContext().getContentResolver(),
            Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
        );
        String expected = new ComponentName(getContext(), QBITAccessibilityService.class).flattenToString();
        result.put("enabled", enabled != null && enabled.toLowerCase().contains(expected.toLowerCase()));
        call.resolve(result);
    }

    @PluginMethod
    public void openAccessibilitySettings(PluginCall call) {
        try {
            Intent intent = new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getActivity().startActivity(intent);
            JSObject result = new JSObject();
            result.put("message", "Se abrieron los ajustes de Accesibilidad.");
            call.resolve(result);
        } catch (Exception error) {
            call.reject("No se pudieron abrir los ajustes de Accesibilidad.", error);
        }
    }

    @PluginMethod
    public void performSystemAction(PluginCall call) {
        String action = call.getString("action", "");
        boolean allowed = action.equals("back") || action.equals("home") ||
            action.equals("notifications") || action.equals("quick_settings") ||
            action.equals("lock_screen");
        if (!allowed) {
            call.reject("Acción del sistema no permitida.");
            return;
        }
        boolean success = QBITAccessibilityService.performQbitGlobalAction(action);
        if (!success) {
            call.reject("QBIT Control no está habilitado o Android no admite esta acción.");
            return;
        }
        JSObject result = new JSObject();
        result.put("message", "Acción ejecutada: " + action);
        call.resolve(result);
    }

    @PluginMethod
    public void openSystemSettings(PluginCall call) {
        String page = call.getString("page", "");
        Intent intent;
        switch (page) {
            case "wifi":
                intent = new Intent(Settings.ACTION_WIFI_SETTINGS);
                break;
            case "bluetooth":
                intent = new Intent(Settings.ACTION_BLUETOOTH_SETTINGS);
                break;
            case "display":
                intent = new Intent(Settings.ACTION_DISPLAY_SETTINGS);
                break;
            case "sound":
                intent = new Intent(Settings.ACTION_SOUND_SETTINGS);
                break;
            case "battery":
                intent = new Intent("android.settings.BATTERY_SAVER_SETTINGS");
                break;
            case "apps":
                intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + getContext().getPackageName()));
                break;
            default:
                call.reject("Sección de Ajustes no permitida.");
                return;
        }
        try {
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            if (intent.resolveActivity(getContext().getPackageManager()) == null) {
                call.reject("Android no ofrece esta pantalla de Ajustes.");
                return;
            }
            getActivity().startActivity(intent);
            JSObject result = new JSObject();
            result.put("message", "Se abrieron los ajustes de " + page + ".");
            call.resolve(result);
        } catch (Exception error) {
            call.reject("No se pudieron abrir los ajustes solicitados.", error);
        }
    }

    @PluginMethod
    public void getBatteryInfo(PluginCall call) {
        try {
            Intent battery = getContext().registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            if (battery == null) {
                call.reject("Android no devolvió información de batería.");
                return;
            }
            int level = battery.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
            int scale = battery.getIntExtra(BatteryManager.EXTRA_SCALE, -1);
            int status = battery.getIntExtra(BatteryManager.EXTRA_STATUS, BatteryManager.BATTERY_STATUS_UNKNOWN);
            if (level < 0 || scale <= 0) {
                call.reject("No se pudo leer el nivel de batería.");
                return;
            }
            int percent = Math.round(level * 100f / scale);
            boolean charging = status == BatteryManager.BATTERY_STATUS_CHARGING ||
                status == BatteryManager.BATTERY_STATUS_FULL;
            JSObject result = new JSObject();
            result.put("level", percent);
            result.put("charging", charging);
            result.put("message", "Batería: " + percent + "% · " + (charging ? "cargando" : "sin cargar"));
            call.resolve(result);
        } catch (Exception error) {
            call.reject("No se pudo consultar la batería.", error);
        }
    }

    @PluginMethod
    public void adjustVolume(PluginCall call) {
        String action = call.getString("action", "");
        AudioManager audio = (AudioManager) getContext().getSystemService(android.content.Context.AUDIO_SERVICE);
        if (audio == null) {
            call.reject("El control de audio no está disponible.");
            return;
        }
        int direction;
        if (action.equals("up")) direction = AudioManager.ADJUST_RAISE;
        else if (action.equals("down")) direction = AudioManager.ADJUST_LOWER;
        else if (action.equals("mute")) direction = AudioManager.ADJUST_MUTE;
        else {
            call.reject("Acción de volumen no válida.");
            return;
        }
        audio.adjustStreamVolume(AudioManager.STREAM_MUSIC, direction, AudioManager.FLAG_SHOW_UI);
        JSObject result = new JSObject();
        result.put("message", action.equals("mute") ? "Audio silenciado." : "Volumen actualizado.");
        call.resolve(result);
    }

    @PluginMethod
    public void adjustBrightness(PluginCall call) {
        String direction = call.getString("direction", "");
        if (!direction.equals("up") && !direction.equals("down")) {
            call.reject("Dirección de brillo no válida.");
            return;
        }
        if (!Settings.System.canWrite(getContext())) {
            try {
                Intent intent = new Intent(Settings.ACTION_MANAGE_WRITE_SETTINGS,
                    Uri.parse("package:" + getContext().getPackageName()));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getActivity().startActivity(intent);
                JSObject result = new JSObject();
                result.put("requiresPermission", true);
                result.put("message", "Permití a QBIT modificar el brillo y volvé a intentarlo.");
                call.resolve(result);
            } catch (Exception error) {
                call.reject("No se pudieron abrir los permisos de brillo.", error);
            }
            return;
        }
        try {
            int current = Settings.System.getInt(getContext().getContentResolver(), Settings.System.SCREEN_BRIGHTNESS);
            int next = Math.max(10, Math.min(255, current + (direction.equals("up") ? 26 : -26)));
            Settings.System.putInt(getContext().getContentResolver(), Settings.System.SCREEN_BRIGHTNESS, next);
            JSObject result = new JSObject();
            result.put("message", "Brillo ajustado.");
            result.put("level", Math.round(next * 100f / 255f));
            call.resolve(result);
        } catch (Exception error) {
            call.reject("No se pudo cambiar el brillo.", error);
        }
    }
}
