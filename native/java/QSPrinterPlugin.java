package __APP_ID__;

import android.Manifest;
import android.annotation.SuppressLint;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothClass;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothSocket;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.IOException;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Sends raw ESC/POS bytes to receipt printers: Bluetooth (SPP), network (TCP 9100) or the RawBT app.
 * Added to the generated Android project by scripts/patch-android.mjs. The web side is js/printing.js.
 * Jobs run on one background thread, one after another, so two receipts never mix.
 */
@CapacitorPlugin(
  name = "QSPrinter",
  permissions = { @Permission(alias = "bluetooth", strings = { Manifest.permission.BLUETOOTH_CONNECT }) }
)
public class QSPrinterPlugin extends Plugin {
  private static final UUID SPP = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");
  private final ExecutorService io = Executors.newSingleThreadExecutor();

  @Override
  protected void handleOnDestroy() {
    io.shutdownNow();
    super.handleOnDestroy();
  }

  // ------------------------------------------------------------------ permissions (Android 12+ asks for "Nearby devices")
  private boolean btGranted() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true;
    return getPermissionState("bluetooth") == PermissionState.GRANTED;
  }

  /** @return true when the permission dialog was started (the call continues in btPermResult) */
  private boolean askBtPermission(PluginCall call) {
    if (btGranted()) return false;
    requestPermissionForAlias("bluetooth", call, "btPermResult");
    return true;
  }

  @PermissionCallback
  private void btPermResult(PluginCall call) {
    if (!btGranted()) {
      call.reject("Bluetooth permission was denied. Allow \"Nearby devices\" for QuickSell POS in the phone's app settings.", "PERMISSION");
      return;
    }
    String m = call.getMethodName();
    if ("getBondedDevices".equals(m)) getBondedDevices(call);
    else if ("print".equals(m)) print(call);
  }

  // ------------------------------------------------------------------ methods
  // Opens a web address in the phone's own browser (not an in-app tab), e.g. the Back Office.
  @PluginMethod
  public void openExternal(PluginCall call) {
    String url = call.getString("url", "");
    if (url == null || !url.matches("(?i)^https?://.+")) { call.reject("Invalid address."); return; }
    try {
      Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
      i.addCategory(Intent.CATEGORY_BROWSABLE);
      i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
      getContext().startActivity(i);
      call.resolve();
    } catch (Exception e) {
      call.reject("No browser found on this device.");
    }
  }

  @PluginMethod
  public void openBluetoothSettings(PluginCall call) {
    try {
      Intent i = new Intent(Settings.ACTION_BLUETOOTH_SETTINGS);
      i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
      getContext().startActivity(i);
      call.resolve();
    } catch (Exception e) {
      call.reject("Could not open Bluetooth settings.");
    }
  }

  @SuppressLint("MissingPermission")
  @PluginMethod
  public void getBondedDevices(PluginCall call) {
    if (askBtPermission(call)) return;
    BluetoothAdapter adapter = adapter();
    if (adapter == null) { call.reject("This phone has no Bluetooth."); return; }
    if (!adapter.isEnabled()) { call.reject("Bluetooth is turned off. Turn it on and try again."); return; }
    JSArray list = new JSArray();
    try {
      Set<BluetoothDevice> bonded = adapter.getBondedDevices();
      if (bonded != null) {
        for (BluetoothDevice d : bonded) {
          JSObject o = new JSObject();
          o.put("name", d.getName() == null ? "" : d.getName());
          o.put("address", d.getAddress());
          BluetoothClass bc = d.getBluetoothClass();
          o.put("printer", bc != null && bc.getMajorDeviceClass() == BluetoothClass.Device.Major.IMAGING);
          list.put(o);
        }
      }
    } catch (SecurityException e) {
      call.reject("Bluetooth permission was denied.", "PERMISSION");
      return;
    }
    JSObject res = new JSObject();
    res.put("devices", list);
    call.resolve(res);
  }

  /** call data: type = bluetooth | network | rawbt, data = base64 ESC/POS bytes, plus address | host + port */
  @PluginMethod
  public void print(final PluginCall call) {
    final String type = call.getString("type", "bluetooth");
    final String b64 = call.getString("data");
    if (b64 == null || b64.isEmpty()) { call.reject("Nothing to print."); return; }

    if ("rawbt".equals(type)) { printRawBt(call, b64); return; }

    final byte[] bytes;
    try { bytes = Base64.decode(b64, Base64.DEFAULT); }
    catch (IllegalArgumentException e) { call.reject("Bad print data."); return; }

    if ("network".equals(type)) {
      final String host = call.getString("host", "");
      final int port = call.getInt("port", 9100);
      if (host.isEmpty()) { call.reject("No printer IP address set."); return; }
      io.execute(() -> {
        try { writeNetwork(host, port, bytes); call.resolve(done(bytes.length)); }
        catch (Exception e) { call.reject(e.getMessage() == null ? "Network printing failed." : e.getMessage()); }
      });
      return;
    }

    // bluetooth
    if (askBtPermission(call)) return;
    final String address = call.getString("address", "");
    io.execute(() -> {
      try { writeBluetooth(address, bytes); call.resolve(done(bytes.length)); }
      catch (Exception e) { call.reject(e.getMessage() == null ? "Bluetooth printing failed." : e.getMessage()); }
    });
  }

  private JSObject done(int n) {
    JSObject o = new JSObject();
    o.put("bytes", n);
    return o;
  }

  // ------------------------------------------------------------------ Bluetooth (classic SPP)
  private BluetoothAdapter adapter() {
    BluetoothManager m = (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
    return m == null ? null : m.getAdapter();
  }

  private static void sleep(long ms) {
    try { Thread.sleep(ms); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
  }

  @SuppressLint("MissingPermission")
  private BluetoothSocket connect(BluetoothDevice dev, int attempt) throws IOException {
    BluetoothSocket s = null;
    try {
      if (attempt == 0) s = dev.createRfcommSocketToServiceRecord(SPP);
      else if (attempt == 1) s = dev.createInsecureRfcommSocketToServiceRecord(SPP);
      else {
        Method m = dev.getClass().getMethod("createRfcommSocket", int.class);   // old / quirky printers
        s = (BluetoothSocket) m.invoke(dev, 1);
      }
      s.connect();
      return s;
    } catch (Exception e) {
      try { if (s != null) s.close(); } catch (Exception ignored) { }
      throw (e instanceof IOException) ? (IOException) e : new IOException(String.valueOf(e.getMessage()));
    }
  }

  @SuppressLint("MissingPermission")
  private void writeBluetooth(String address, byte[] data) throws IOException {
    BluetoothAdapter adapter = adapter();
    if (adapter == null) throw new IOException("This phone has no Bluetooth.");
    if (!adapter.isEnabled()) throw new IOException("Bluetooth is turned off. Turn it on and try again.");
    if (address == null || !BluetoothAdapter.checkBluetoothAddress(address)) throw new IOException("No valid Bluetooth printer is selected.");

    BluetoothDevice dev = adapter.getRemoteDevice(address);
    try { adapter.cancelDiscovery(); } catch (Exception ignored) { }

    BluetoothSocket socket = null;
    IOException last = null;
    for (int attempt = 0; attempt < 3 && socket == null; attempt++) {
      try { socket = connect(dev, attempt); }
      catch (IOException e) { last = e; sleep(350); }
    }
    if (socket == null) {
      throw new IOException("Could not connect to the printer. Check that it is on, in range and paired. (" + (last == null ? "" : last.getMessage()) + ")");
    }
    try {
      OutputStream out = socket.getOutputStream();
      int off = 0;
      while (off < data.length) {
        int n = Math.min(480, data.length - off);       // small chunks: cheap printers have tiny buffers
        out.write(data, off, n);
        out.flush();
        off += n;
        sleep(12);
      }
      sleep(Math.min(2500, 300 + data.length / 25));   // closing too early can cut the last lines off
    } finally {
      try { socket.close(); } catch (Exception ignored) { }
    }
  }

  // ------------------------------------------------------------------ network (raw TCP, usually port 9100)
  private void writeNetwork(String host, int port, byte[] data) throws IOException {
    Socket s = new Socket();
    try {
      s.connect(new InetSocketAddress(host, port), 4000);
      s.setSoTimeout(4000);
      OutputStream out = s.getOutputStream();
      out.write(data);
      out.flush();
      sleep(Math.min(2000, 250 + data.length / 40));
    } catch (IOException e) {
      throw new IOException("Could not reach the printer at " + host + ":" + port + ". Is it on and on the same WiFi? (" + e.getMessage() + ")");
    } finally {
      try { s.close(); } catch (Exception ignored) { }
    }
  }

  // ------------------------------------------------------------------ RawBT app
  private void printRawBt(PluginCall call, String b64) {
    try {
      String clean = b64.replace("\n", "").replace("\r", "");
      Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse("rawbt:base64," + clean));
      i.setPackage("ru.a402d.rawbtprinter");
      i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
      getContext().startActivity(i);
      call.resolve(done(clean.length()));
    } catch (ActivityNotFoundException e) {
      call.reject("The RawBT app is not installed. Install it from the Play Store, or choose another connection.");
    } catch (Exception e) {
      call.reject("Could not hand the receipt to RawBT: " + e.getMessage());
    }
  }
}
