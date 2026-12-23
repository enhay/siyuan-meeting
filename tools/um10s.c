// UM10S V1.2 Telephony report 1. Off-Hook enables button reports, Mute
// controls both the microphone and its LED. The parent owns the stdin pipe.
#include <IOKit/hid/IOHIDManager.h>
#include <signal.h>
#include <stdio.h>
#include <unistd.h>

static IOHIDDeviceRef mic;
static bool muted;
static CFRunLoopTimerRef pending;
static volatile sig_atomic_t quitting;

static void stop(int signal) { quitting = 1; }

static bool output(bool offHook, bool mute) {
    uint8_t data[] = {1, offHook | (mute << 1)};
    if (IOHIDDeviceSetReport(mic, kIOHIDReportTypeOutput, 1, data, sizeof data)) {
        puts("error");
        return false;
    }
    muted = mute;
    return true;
}

static void cancelClick(void) {
    if (!pending) return;
    CFRunLoopTimerInvalidate(pending);
    CFRelease(pending);
    pending = NULL;
}

static void singleClick(CFRunLoopTimerRef timer, void *context) {
    cancelClick();
    if (output(true, !muted)) puts(muted ? "mute" : "unmute");
}

static void report(void *context, IOReturn result, void *sender, IOHIDReportType type,
                   uint32_t id, uint8_t *data, CFIndex length) {
    if (sender != mic || result || id != 1 || length != 2 || data[0] != 1) return;
    if (data[1] != 3) return; // Only the Phone Mute pulse with Off-Hook set.
    if (pending) {
        cancelClick();
        puts("double");
        return;
    }
    // Wait for the second pulse before muting, so a double click never cuts audio.
    pending = CFRunLoopTimerCreate(NULL, CFAbsoluteTimeGetCurrent() + 0.45, 0, 0, 0, singleClick, NULL);
    CFRunLoopAddTimer(CFRunLoopGetCurrent(), pending, kCFRunLoopDefaultMode);
}

static void connectMic(void *context, IOReturn result, void *sender, IOHIDDeviceRef device) {
    if (result || mic) return;
    mic = device;
    if (!output(true, false)) mic = NULL;
}

static void disconnectMic(void *context, IOReturn result, void *sender, IOHIDDeviceRef device) {
    if (device != mic) return;
    cancelClick();
    mic = NULL;
    puts("disconnected");
}

static void command(CFFileDescriptorRef fd, CFOptionFlags flags, void *context) {
    char op;
    if (read(STDIN_FILENO, &op, 1) != 1) {
        quitting = 1;
        CFRunLoopStop(CFRunLoopGetCurrent());
        return;
    }
    if (op == 'u' && mic && output(true, false)) puts("unmuted");
    CFFileDescriptorEnableCallBacks(fd, kCFFileDescriptorReadCallBack);
}

int main(void) {
    setbuf(stdout, NULL);
    signal(SIGPIPE, SIG_IGN);
    signal(SIGTERM, stop);
    signal(SIGINT, stop);
    signal(SIGHUP, stop);
    IOHIDManagerRef manager = IOHIDManagerCreate(NULL, 0);
    int vendor = 0xcafe, product = 0xb20a;
    const void *keys[] = {CFSTR("VendorID"), CFSTR("ProductID"), CFSTR("Product")};
    const void *values[] = {CFNumberCreate(NULL, kCFNumberIntType, &vendor),
                            CFNumberCreate(NULL, kCFNumberIntType, &product), CFSTR("UM10S")};
    IOHIDManagerSetDeviceMatching(manager, CFDictionaryCreate(NULL, keys, values, 3,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks));
    IOHIDManagerRegisterDeviceMatchingCallback(manager, connectMic, NULL);
    IOHIDManagerRegisterDeviceRemovalCallback(manager, disconnectMic, NULL);
    IOHIDManagerRegisterInputReportCallback(manager, report, NULL);
    IOHIDManagerScheduleWithRunLoop(manager, CFRunLoopGetCurrent(), kCFRunLoopDefaultMode);
    if (IOHIDManagerOpen(manager, 0)) return 1;

    CFFileDescriptorRef input = CFFileDescriptorCreate(NULL, STDIN_FILENO, false, command, NULL);
    CFFileDescriptorEnableCallBacks(input, kCFFileDescriptorReadCallBack);
    CFRunLoopAddSource(CFRunLoopGetCurrent(), CFFileDescriptorCreateRunLoopSource(NULL, input, 0),
                       kCFRunLoopDefaultMode);
    while (!quitting) CFRunLoopRunInMode(kCFRunLoopDefaultMode, 1, false);
    cancelClick();
    if (mic) output(false, muted);
    IOHIDManagerClose(manager, 0);
    return 0;
}
