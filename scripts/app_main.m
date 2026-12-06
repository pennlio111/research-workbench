// Workbench.app's executable — a real Mac app, so the icon can outlive the window.
//
// The bundle used to be a shell script that started the server and exited. That
// was a deliberate choice with one bad consequence: a process that has exited
// has no Dock icon, so closing the workbench window left nothing behind to
// click and nothing to right-click → Quit. The workbench was still serving; it
// just stopped looking like a running app, which is the same thing to anyone
// who is not reading `ps`.
//
// The reason the script exited was sound. A `.app`'s main executable is
// expected to run a Cocoa event loop, and a shell script has none, so it never
// answers the "reopen" Apple Event a Dock click sends and macOS reports the
// process as not responding — the tidy lifetime was buying a beachball. The fix
// is not a longer-lived shell script. It is to run the event loop the platform
// is asking for, which is all this file does: own the icon, answer reopen,
// open the window, and stop the server on quit.
//
// Still not Electron. The window is the browser you already have, in Chrome's
// app mode; this process renders nothing. What it provides is the *app* — an
// icon that means "the workbench is up", a window that comes back when you
// click it, and a Quit that quits.
//
// Objective-C rather than Swift because this has to compile on whatever
// Command Line Tools the machine happens to have; clang against the Cocoa
// headers always works, while swiftc refuses any SDK whose interfaces were
// built by a different compiler build than the one installed.
//
// Everything that varies is read from the bundle's Info.plist (WBRepository,
// WBPort), so make_app.sh bakes the checkout path into the plist rather than
// into this binary: the executable is compiled once and never patched, and the
// app stays inspectable with `defaults read`.

#import <Cocoa/Cocoa.h>

static NSString *repoPath;
static NSString *logPath;
static NSInteger serverPort;
static NSString *baseURL;

static NSString *PlistValue(NSString *key) {
    id value = [[NSBundle mainBundle] objectForInfoDictionaryKey:key];
    return [value isKindOfClass:[NSString class]] ? value : nil;
}

static NSString *EnvValue(NSString *key) {
    return [[NSProcessInfo processInfo] environment][key];
}

// The same log every other path writes to. Opened once and appended to; the
// child processes below inherit it, so quickstart's account of itself lands in
// the same file as ours.
static void OpenLog(NSString *home) {
    [[NSFileManager defaultManager] createDirectoryAtPath:home
                              withIntermediateDirectories:YES
                                               attributes:nil
                                                    error:NULL];
    freopen(logPath.fileSystemRepresentation, "a", stdout);
    freopen(logPath.fileSystemRepresentation, "a", stderr);
    setvbuf(stdout, NULL, _IOLBF, 0);
}

@interface Workbench : NSObject <NSApplicationDelegate>
// Guards the cold path: a Dock click while npm is still running must not start
// a second quickstart. Touched on the main thread only.
@property (nonatomic) BOOL busy;
// Held only so ARC does not release the sources the moment they are resumed.
@property (nonatomic, strong) NSMutableArray *signalSources;
@end

@implementation Workbench

#pragma mark - lifecycle

- (void)applicationDidFinishLaunching:(NSNotification *)note {
    self.signalSources = [NSMutableArray array];
    [self buildMenu];
    [self watchForSignals];
    NSLog(@"launch from %@", repoPath);
    [self ensureServing];
}

// A Dock click, or opening the app while it is already running. This is the
// event the old shell launcher could not answer at all.
- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)flag {
    [self ensureServing];
    return YES;
}

// Quit means quit: stop the server, then go. The icon owns the server's
// lifetime again, now that there is an event loop to make that honest.
//
// stop.sh runs on the main thread and this returns NSTerminateNow, rather than
// the tidier-looking NSTerminateLater with a reply from a background queue.
// That version was written first and does not work: while AppKit waits for
// `replyToApplicationShouldTerminate:` it is not draining the main queue, so
// the reply never arrives and the app hangs in a half-quit state with the
// server already down — the worst of both. Blocking here costs the fraction of
// a second uvicorn takes to answer SIGTERM, and quitting is the one moment
// where nothing else is waiting on this thread.
- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
    NSString *stop = [repoPath stringByAppendingPathComponent:@"scripts/stop.sh"];
    if (![[NSFileManager defaultManager] isExecutableFileAtPath:stop]) {
        return NSTerminateNow;
    }

    NSLog(@"quit: stopping the server on %ld", (long)serverPort);
    [self closeWindows];
    [self run:@"/bin/bash"
         args:@[stop]
          env:@{@"PORT": [@(serverPort) stringValue]}
         wait:YES];
    return NSTerminateNow;
}

// `pkill Workbench`, a logout, or anything else that sends a signal rather than
// an Apple Event. AppKit does not handle these itself, so without this the
// process would vanish leaving uvicorn behind — the one failure this whole
// change is meant to remove, arrived at from the other direction.
- (void)watchForSignals {
    for (NSNumber *sig in @[@(SIGTERM), @(SIGINT), @(SIGHUP)]) {
        signal(sig.intValue, SIG_IGN);
        dispatch_source_t source = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, sig.unsignedIntValue,
                                                          0, dispatch_get_main_queue());
        dispatch_source_set_event_handler(source, ^{ [NSApp terminate:nil]; });
        dispatch_resume(source);
        [self.signalSources addObject:source];
    }
}

#pragma mark - menus

- (void)buildMenu {
    NSMenu *bar = [[NSMenu alloc] init];
    NSMenuItem *appItem = [[NSMenuItem alloc] init];
    [bar addItem:appItem];

    NSMenu *appMenu = [[NSMenu alloc] init];
    [appMenu addItemWithTitle:@"About Research Workbench"
                       action:@selector(orderFrontStandardAboutPanel:)
                keyEquivalent:@""];
    [appMenu addItem:[NSMenuItem separatorItem]];
    [appMenu addItemWithTitle:@"Open Workbench Window" action:@selector(openWindowItem:) keyEquivalent:@"n"].target = self;
    [appMenu addItemWithTitle:@"Restart Server" action:@selector(restartItem:) keyEquivalent:@"r"].target = self;
    [appMenu addItemWithTitle:@"Open Log" action:@selector(openLogItem:) keyEquivalent:@"l"].target = self;
    [appMenu addItem:[NSMenuItem separatorItem]];
    [appMenu addItemWithTitle:@"Hide Research Workbench" action:@selector(hide:) keyEquivalent:@"h"];
    [appMenu addItemWithTitle:@"Quit Research Workbench" action:@selector(terminate:) keyEquivalent:@"q"];
    appItem.submenu = appMenu;

    NSApp.mainMenu = bar;
}

// What a right-click on the Dock icon shows. macOS appends Quit itself, which
// is the item this whole change exists to provide.
- (NSMenu *)applicationDockMenu:(NSApplication *)sender {
    NSMenu *menu = [[NSMenu alloc] init];
    [menu addItemWithTitle:@"Open Window" action:@selector(openWindowItem:) keyEquivalent:@""].target = self;
    [menu addItemWithTitle:@"Restart Server" action:@selector(restartItem:) keyEquivalent:@""].target = self;
    [menu addItemWithTitle:@"Open Log" action:@selector(openLogItem:) keyEquivalent:@""].target = self;
    return menu;
}

- (void)openWindowItem:(id)sender {
    [self ensureServing];
}

- (void)openLogItem:(id)sender {
    [[NSWorkspace sharedWorkspace] openURL:[NSURL fileURLWithPath:logPath]];
}

- (void)restartItem:(id)sender {
    if (self.busy) return;
    self.busy = YES;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSLog(@"restart requested");
        [self run:@"/bin/bash"
             args:@[[repoPath stringByAppendingPathComponent:@"scripts/stop.sh"]]
              env:@{@"PORT": [@(serverPort) stringValue]}
             wait:YES];
        [self coldStart];
        dispatch_async(dispatch_get_main_queue(), ^{ self.busy = NO; });
    });
}

#pragma mark - the server

// The path a Dock click takes almost every time: the server is up, so this
// costs one local request and raises the window.
- (void)ensureServing {
    if (self.busy) return;
    self.busy = YES;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        if ([self serverIsUp]) {
            NSLog(@"already serving; raising the window");
            [self openWindow];
        } else {
            [self coldStart];
        }
        dispatch_async(dispatch_get_main_queue(), ^{ self.busy = NO; });
    });
}

// Everything else is quickstart's job — the venv, npm, a stale frontend bundle,
// uvicorn — and it opens the window itself once the server answers, which is
// why nothing here does. The launcher used to duplicate those checks; they
// drifted, in the usual way.
- (void)coldStart {
    NSFileManager *fm = [NSFileManager defaultManager];

    if (![fm fileExistsAtPath:repoPath]) {
        [self alert:[NSString stringWithFormat:@"The workbench is not at %@ any more.", repoPath]
             detail:@"Rebuild the app with 'make app' from wherever the checkout lives now."];
        return;
    }
    NSString *quickstart = [repoPath stringByAppendingPathComponent:@"scripts/quickstart.sh"];
    if (![fm isExecutableFileAtPath:quickstart]) {
        [self alert:[NSString stringWithFormat:@"Missing %@.", quickstart]
             detail:@"Update the checkout and rebuild the app with 'make app'."];
        return;
    }

    // A cold checkout is minutes of npm, and a Finder-launched process has no
    // terminal to say so in. Only worth an alert when there is genuinely
    // nothing to start from — a merely stale bundle rebuilds in seconds.
    BOOL ready = [fm isExecutableFileAtPath:[repoPath stringByAppendingPathComponent:@".venv/bin/python"]]
        && [fm fileExistsAtPath:[repoPath stringByAppendingPathComponent:@"frontend/node_modules"]]
        && [fm fileExistsAtPath:[repoPath stringByAppendingPathComponent:@"frontend/dist/index.html"]];
    if (!ready) {
        [self alert:@"Setting up the workbench for the first time."
             detail:@"This takes a few minutes. The window opens when it is ready."];
    }

    NSLog(@"cold start on %ld", (long)serverPort);
    int code = [self run:@"/bin/bash"
                    args:@[quickstart, @"--detach", @"--port", [@(serverPort) stringValue]]
                     env:nil
                    wait:YES];
    if (code == 0) {
        NSLog(@"up on %ld", (long)serverPort);
    } else {
        NSLog(@"quickstart failed (%d)", code);
        [self alert:[NSString stringWithFormat:@"The workbench could not start on port %ld.", (long)serverPort]
             detail:[NSString stringWithFormat:@"The log is at %@", logPath]];
    }
}

- (BOOL)serverIsUp {
    NSURL *health = [NSURL URLWithString:[baseURL stringByAppendingString:@"/api/health"]];
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:health
                                                          cachePolicy:NSURLRequestReloadIgnoringLocalCacheData
                                                      timeoutInterval:2];
    __block BOOL ok = NO;
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    [[[NSURLSession sharedSession] dataTaskWithRequest:request
                                    completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        ok = [response isKindOfClass:[NSHTTPURLResponse class]]
            && ((NSHTTPURLResponse *)response).statusCode == 200;
        dispatch_semaphore_signal(done);
    }] resume];
    dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 4 * NSEC_PER_SEC));
    return ok;
}

#pragma mark - the window

// The binary, not `open -na`: `open` hands its arguments to whichever instance
// of Chrome is already running, and that instance quietly drops `--app` — you
// get an ordinary tab and no error.
//
// Raise before launch, because `--app` has no idea the window it is being
// asked for is already on screen: it opens another one every time, and a
// morning of clicking the icon leaves a stack of identical windows. Chrome is
// the only one that knows which window is showing the workbench, so it is the
// one asked.
- (void)openWindow {
    NSString *browser = EnvValue(@"WORKBENCH_BROWSER") ?: @"";
    if ([browser isEqualToString:@"none"]) {
        NSLog(@"not opening a window");
        return;
    }
    NSString *chrome = @"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    if ([browser isEqualToString:@"default"] || ![[NSFileManager defaultManager] isExecutableFileAtPath:chrome]) {
        [[NSWorkspace sharedWorkspace] openURL:[NSURL URLWithString:baseURL]];
        return;
    }
    // Installed in Chrome as an app, the workbench is a window Chrome itself
    // keeps track of: opening that app brings its window back — un-minimized,
    // never a second one (the manifest asks for "focus-existing"). The
    // AppleScript below cannot see an `--app` window, so it is only the fallback.
    NSURL *installed = [self installedWebApp];
    if (installed) {
        NSWorkspaceOpenConfiguration *conf = [NSWorkspaceOpenConfiguration configuration];
        conf.activates = YES;
        [[NSWorkspace sharedWorkspace] openApplicationAtURL:installed configuration:conf completionHandler:nil];
        NSLog(@"opened the workbench installed in Chrome");
        return;
    }
    if ([self raiseExistingWindow]) {
        NSLog(@"raised the window that was already open");
        return;
    }
    [self run:chrome args:@[[@"--app=" stringByAppendingString:baseURL]] env:nil wait:NO];
}

// The workbench installed as an app in Chrome (Chrome menu → Cast, save and
// share → Install page as app), found by the name its manifest gives it. Its
// id is no help: Chrome derives that in ways that are not ours to repeat.
- (NSURL *)installedWebApp {
    NSString *dir = [NSHomeDirectory() stringByAppendingPathComponent:@"Applications/Chrome Apps.localized"];
    for (NSString *name in [[NSFileManager defaultManager] contentsOfDirectoryAtPath:dir error:nil] ?: @[]) {
        if (![name hasSuffix:@".app"]) continue;
        NSString *app = [dir stringByAppendingPathComponent:name];
        NSDictionary *info = [NSDictionary dictionaryWithContentsOfFile:
            [app stringByAppendingPathComponent:@"Contents/Info.plist"]];
        if ([info[@"CrAppModeShortcutName"] isEqual:@"Research Workbench"]) return [NSURL fileURLWithPath:app];
    }
    return nil;
}

// YES if Chrome had a window on the workbench and brought it to the front.
//
// NO covers every way this can decline — Chrome is not running, no window is
// showing the workbench, the reader has not granted the automation permission
// — and the caller opens a new window, which is what it did before any of this
// existed. A refused permission costs the improvement, never the app.
- (BOOL)raiseExistingWindow {
    // Asking would *launch* Chrome otherwise: `tell application` starts what it
    // talks to. Nothing to raise, and starting a browser to find that out is
    // not a thing a Dock click should do.
    if ([NSRunningApplication runningApplicationsWithBundleIdentifier:@"com.google.Chrome"].count == 0) return NO;

    // Thirty seconds, not the three the quit path uses, and the difference is
    // the permission prompt: the *first* of these asks macOS to ask the reader,
    // and the script sits blocked until they answer. Three seconds timed out
    // while the dialog was still on screen, which reads as the raise being
    // broken by the very click that was granting it. Afterwards the answer is
    // cached and this returns in a tenth of a second. (Ad-hoc signed builds are
    // identified by their hash, so `make app` produces a new app as far as
    // macOS is concerned, and the prompt comes back once per rebuild.)
    NSString *script = [NSString stringWithFormat:
        @"with timeout of 30 seconds\n"
        @"  tell application \"Google Chrome\"\n"
        @"    repeat with w in windows\n"
        @"      repeat with t in tabs of w\n"
        @"        if URL of t starts with \"%@\" then\n"
        @"          set index of w to 1\n"
        @"          activate\n"
        @"          return \"raised\"\n"
        @"        end if\n"
        @"      end repeat\n"
        @"    end repeat\n"
        @"  end tell\n"
        @"end timeout\n"
        @"return \"none\"\n", baseURL];
    return [[self osascript:script] isEqualToString:@"raised"];
}

// Take the window with us on the way out. A window left pointing at a server
// that has just been stopped is not a window anyone wants: it looks like the
// app, and everything in it is broken.
//
// Only windows that are *nothing but* the workbench — one tab, and it is ours.
// A tab someone opened alongside their mail is their window, not this app's,
// and quitting is no reason to close it.
- (void)closeWindows {
    if ([NSRunningApplication runningApplicationsWithBundleIdentifier:@"com.google.Chrome"].count == 0) return;
    NSString *script = [NSString stringWithFormat:
        @"with timeout of 3 seconds\n"
        @"  tell application \"Google Chrome\"\n"
        @"    set doomed to {}\n"
        @"    repeat with w in windows\n"
        @"      set ts to tabs of w\n"
        @"      if (count of ts) is 1 and (URL of item 1 of ts) starts with \"%@\" then\n"
        @"        set end of doomed to id of w\n"
        @"      end if\n"
        @"    end repeat\n"
        @"    repeat with wid in doomed\n"
        @"      try\n"
        @"        close (first window whose id is wid)\n"
        @"      end try\n"
        @"    end repeat\n"
        @"    return (count of doomed) as text\n"
        @"  end tell\n"
        @"end timeout\n", baseURL];
    NSString *shut = [self osascript:script];
    if (shut.length) NSLog(@"closed %@ workbench window(s)", shut);
}

/// osascript rather than NSAppleScript: a script that talks to another app has
/// to be sent from somewhere, and a separate process is somewhere this one's
/// event loop is not — a Chrome that is busy cannot hang the Dock icon. The
/// `with timeout` in the scripts above is the other half of that.
- (NSString *)osascript:(NSString *)source {
    NSTask *task = [[NSTask alloc] init];
    task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/osascript"];
    task.arguments = @[@"-e", source];
    NSPipe *out = [NSPipe pipe];
    task.standardOutput = out;
    task.standardError = [NSFileHandle fileHandleWithNullDevice];

    NSError *error = nil;
    if (![task launchAndReturnError:&error]) {
        NSLog(@"osascript would not run: %@", error.localizedDescription);
        return nil;
    }
    NSData *data = [out.fileHandleForReading readDataToEndOfFile];
    [task waitUntilExit];
    if (task.terminationStatus != 0) {
        // Overwhelmingly this is the automation permission being refused, and
        // it is worth one line in the log rather than silence.
        NSLog(@"osascript declined (%d) — falling back", task.terminationStatus);
        return nil;
    }
    NSString *text = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    return [text stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
}

#pragma mark - plumbing

- (int)run:(NSString *)path args:(NSArray<NSString *> *)args env:(NSDictionary *)extra wait:(BOOL)wait {
    NSTask *task = [[NSTask alloc] init];
    task.executableURL = [NSURL fileURLWithPath:path];
    task.arguments = args;
    task.currentDirectoryURL = [NSURL fileURLWithPath:repoPath.length ? repoPath : NSHomeDirectory()];

    // The Finder gives a process almost no PATH, and the venv's python is a
    // symlink into whichever interpreter built it.
    NSMutableDictionary *env = [[[NSProcessInfo processInfo] environment] mutableCopy];
    NSString *inherited = env[@"PATH"] ?: @"";
    env[@"PATH"] = [@"/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:" stringByAppendingString:inherited];
    [env addEntriesFromDictionary:extra ?: @{}];
    task.environment = env;

    // Our own children write to the log. The browser is the exception — it gets
    // /dev/null, since nothing it has to say is about the workbench.
    NSFileHandle *sink = nil;
    if (wait) {
        sink = [NSFileHandle fileHandleForWritingAtPath:logPath];
        [sink seekToEndOfFile];
    }
    task.standardOutput = sink ?: [NSFileHandle fileHandleWithNullDevice];
    task.standardError = sink ?: [NSFileHandle fileHandleWithNullDevice];

    NSError *error = nil;
    if (![task launchAndReturnError:&error]) {
        NSLog(@"could not run %@: %@", path, error.localizedDescription);
        return -1;
    }
    if (!wait) return 0;
    [task waitUntilExit];
    return task.terminationStatus;
}

- (void)alert:(NSString *)message detail:(NSString *)detail {
    dispatch_async(dispatch_get_main_queue(), ^{
        NSAlert *a = [[NSAlert alloc] init];
        a.messageText = message;
        a.informativeText = detail;
        a.alertStyle = NSAlertStyleInformational;
        [a addButtonWithTitle:@"OK"];
        [NSApp activateIgnoringOtherApps:YES];
        [a runModal];
    });
}

@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        repoPath = PlistValue(@"WBRepository") ?: @"";
        serverPort = [(EnvValue(@"WORKBENCH_PORT") ?: PlistValue(@"WBPort") ?: @"8420") integerValue];
        if (serverPort <= 0) serverPort = 8420;
        baseURL = [NSString stringWithFormat:@"http://127.0.0.1:%ld", (long)serverPort];

        NSString *home = EnvValue(@"RESEARCH_WORKBENCH_HOME")
            ?: [NSHomeDirectory() stringByAppendingPathComponent:@".research-workbench"];
        logPath = [home stringByAppendingPathComponent:@"app.log"];
        OpenLog(home);

        NSApplication *app = [NSApplication sharedApplication];
        Workbench *delegate = [[Workbench alloc] init];
        app.delegate = delegate;
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        [app run];
    }
    return 0;
}
