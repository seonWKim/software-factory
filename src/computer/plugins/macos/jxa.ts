// The one JavaScript for Automation script every macOS Computer action runs (`osascript -l JavaScript -e JXA <action>
// <numbers...>`). Its source is a constant: callers pass numbers and checked names as argv, and the text type() sends
// and the app name focusApp() looks for in environment variables (TEXT_ENV, APP_ENV), so nothing a caller gives ever
// becomes script source. It prints one JSON value.
//
// CoreGraphics functions the JXA bridge does not describe (CGPreflightScreenCaptureAccess, the non-variadic
// CGEventCreateScrollWheelEvent2) or describes with a UniChar array it cannot fill (CGEventKeyboardSetUnicodeString)
// are bound by hand with ObjC.bindFunction. Every event is posted to the HID tap (kCGHIDEventTap = 0).

export const TEXT_ENV = "SF_COMPUTER_TEXT";
export const APP_ENV = "SF_COMPUTER_APP";

export const JXA = String.raw`
ObjC.import('CoreGraphics');
ObjC.import('ApplicationServices');
ObjC.import('AppKit');

function env(name) {
  var v = $.NSProcessInfo.processInfo.environment.objectForKey(name);
  return v.isNil() ? '' : v.js;
}
function post(e) { $.CGEventPost(0, e); }
function pause(s) { delay(s); }
function point(x, y) { return $.CGPointMake(Number(x), Number(y)); }
function mouse(type, x, y, button, clicks) {
  var e = $.CGEventCreateMouseEvent($(), type, point(x, y), button);
  if (clicks) $.CGEventSetIntegerValueField(e, 1, clicks); // kCGMouseEventClickState
  post(e);
}
// The regular apps (NSApplicationActivationPolicyRegular: the ones with a Dock icon and windows).
function regularApps() {
  return ObjC.unwrap($.NSWorkspace.sharedWorkspace.runningApplications).filter(function (a) {
    return a.activationPolicy == 0 && !a.localizedName.isNil();
  });
}
// Each pid's front window title: the first named normal-layer window, front to back, of the on-screen windows
// (kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements). Titles need Screen Recording; without it
// macOS leaves kCGWindowName out, and the title is ''.
function windowTitles() {
  var out = {};
  var ref = $.CGWindowListCopyWindowInfo(1 | 16, 0);
  var wins = ref ? ObjC.deepUnwrap(ObjC.castRefToObject(ref)) : [];
  (wins || []).forEach(function (w) {
    if (w.kCGWindowLayer !== 0 || typeof w.kCGWindowName !== 'string' || w.kCGWindowName === '') return;
    if (out[w.kCGWindowOwnerPID] === undefined) out[w.kCGWindowOwnerPID] = w.kCGWindowName;
  });
  return out;
}
function frontPid() {
  var f = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  return f.isNil() ? -1 : f.processIdentifier;
}

function run(argv) {
  var a = argv[0];
  if (a === 'permissions') {
    ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []]);
    return JSON.stringify({ accessibility: !!$.AXIsProcessTrusted(), screenRecording: !!$.CGPreflightScreenCaptureAccess() });
  }
  if (a === 'display') {
    var b = $.CGDisplayBounds($.CGMainDisplayID());
    return JSON.stringify({ width: b.size.width, height: b.size.height });
  }
  if (a === 'move') { mouse(5, argv[1], argv[2], 0, 0); return 'null'; } // kCGEventMouseMoved
  if (a === 'click') {
    var x = argv[1], y = argv[2], right = argv[3] === 'right';
    var down = right ? 3 : 1, up = right ? 4 : 2, button = right ? 1 : 0; // kCGEvent{Left,Right}Mouse{Down,Up}
    mouse(5, x, y, 0, 0);
    pause(0.02);
    mouse(down, x, y, button, 1);
    mouse(up, x, y, button, 1);
    return 'null';
  }
  if (a === 'scroll') {
    // The wheel event goes where the pointer is: move there first. Units are pixels (kCGScrollEventUnitPixel = 0).
    ObjC.bindFunction('CGEventCreateScrollWheelEvent2', ['void*', ['void*', 'int', 'unsigned int', 'int', 'int', 'int']]);
    mouse(5, argv[1], argv[2], 0, 0);
    pause(0.02);
    post($.CGEventCreateScrollWheelEvent2($(), 0, 2, Number(argv[3]), Number(argv[4]), 0)); // wheel 1 vertical, 2 horizontal
    return 'null';
  }
  if (a === 'key') {
    var code = Number(argv[1]), flags = Number(argv[2]);
    [true, false].forEach(function (isDown) {
      var e = $.CGEventCreateKeyboardEvent($(), code, isDown);
      $.CGEventSetFlags(e, flags);
      post(e);
    });
    return 'null';
  }
  if (a === 'type') {
    ObjC.bindFunction('CGEventKeyboardSetUnicodeString', ['void', ['void*', 'unsigned long', 'void*']]);
    // One event carries at most 20 UTF-16 units; never split a character between two events.
    var chunks = [], cur = '';
    Array.from(env('${TEXT_ENV}')).forEach(function (ch) {
      if (cur.length + ch.length > 20) { chunks.push(cur); cur = ''; }
      cur += ch;
    });
    if (cur) chunks.push(cur);
    chunks.forEach(function (chunk) {
      var s = $.NSString.alloc.initWithUTF8String(chunk);
      var bytes = s.dataUsingEncoding($.NSUTF16LittleEndianStringEncoding).bytes;
      [true, false].forEach(function (isDown) {
        var e = $.CGEventCreateKeyboardEvent($(), 0, isDown);
        $.CGEventSetFlags(e, 0);
        $.CGEventKeyboardSetUnicodeString(e, s.length, bytes);
        post(e);
      });
      pause(0.01);
    });
    return 'null';
  }
  if (a === 'listApps') {
    // One entry per name: [{ name, front, window_title }]; at most one is in front.
    var titles = windowTitles(), pid = frontPid(), byName = {}, apps = [];
    regularApps().forEach(function (r) {
      var n = r.localizedName.js, isFront = r.processIdentifier === pid, title = titles[r.processIdentifier] || '';
      var hit = byName[n];
      if (!hit) { hit = byName[n] = { name: n, front: false, window_title: '' }; apps.push(hit); }
      if (isFront) { hit.front = true; hit.window_title = title; }
      else if (!hit.front && hit.window_title === '') hit.window_title = title;
    });
    return JSON.stringify(apps);
  }
  if (a === 'focusApp') {
    var name = env('${APP_ENV}');
    var hit = regularApps().filter(function (r) { return r.localizedName.js === name; })[0];
    if (!hit) throw new Error('no running app is named ' + JSON.stringify(name));
    var id = hit.bundleIdentifier;
    if (!id.isNil()) Application(id.js).activate(); // by bundle id: never launches another app of the same name
    else hit.activateWithOptions(3); // NSApplicationActivateAllWindows | NSApplicationActivateIgnoringOtherApps
    // Activation is asynchronous: wait up to 1.5 s (15 x 0.1 s) for it to be in front.
    for (var i = 0; i < 15; i++) {
      if (frontPid() === hit.processIdentifier) return 'null';
      pause(0.1);
    }
    throw new Error(name + ' did not come to the front');
  }
  throw new Error('unknown action ' + a);
}
`;
