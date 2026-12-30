//! Use the same Notification Center as the existing Mac bundles, but only listen
//! for clicks. Tracking each dismissal in notify-rust adds a waiting thread and
//! a repeating, synchronous query on the AppKit main loop per delivered notice.
#![allow(deprecated)] // NSUserNotification matches the existing app's notification permissions.

use std::cell::OnceCell;

use objc2::{
    DefinedClass, MainThreadOnly, define_class, msg_send,
    rc::Retained,
    runtime::{AnyObject, ProtocolObject},
};
use objc2_foundation::{
    MainThreadMarker, NSDictionary, NSObject, NSObjectProtocol, NSString, NSUserNotification,
    NSUserNotificationActivationType, NSUserNotificationCenter, NSUserNotificationCenterDelegate,
    ns_string,
};
use tauri::AppHandle;

use super::{Notice, open_notice};

define_class!(
    // SAFETY: NSObject has no subclassing requirements. AppKit invokes the
    // notification center delegate on the main thread.
    #[unsafe(super = NSObject)]
    #[thread_kind = MainThreadOnly]
    #[ivars = AppHandle]
    struct CrossAgentsNoticeDelegate;

    unsafe impl NSObjectProtocol for CrossAgentsNoticeDelegate {}

    unsafe impl NSUserNotificationCenterDelegate for CrossAgentsNoticeDelegate {
        #[unsafe(method(userNotificationCenter:didActivateNotification:))]
        fn activated(&self, center: &NSUserNotificationCenter, note: &NSUserNotification) {
            if note.activationType() == NSUserNotificationActivationType::ContentsClicked {
                open_notice(self.ivars(), destination(note));
                center.removeDeliveredNotification(note);
            }
        }
    }
);

pub fn install_notice_actions(app: &AppHandle) -> Result<(), &'static str> {
    let mtm = MainThreadMarker::new().ok_or("notification setup requires the main thread")?;
    thread_local! {
        static DELEGATE: OnceCell<Retained<CrossAgentsNoticeDelegate>> = const { OnceCell::new() };
    }
    DELEGATE.with(|slot| {
        let delegate = slot.get_or_init(|| {
            let this = CrossAgentsNoticeDelegate::alloc(mtm).set_ivars(app.clone());
            // SAFETY: NSObject's designated initializer takes no arguments.
            unsafe { msg_send![super(this), init] }
        });
        // SAFETY: the center does not retain its delegate. The main thread owns
        // this single reference for the lifetime of the application event loop.
        unsafe {
            NSUserNotificationCenter::defaultUserNotificationCenter()
                .setDelegate(Some(ProtocolObject::from_ref(&**delegate)));
        }
    });
    Ok(())
}

fn notification(notice: &Notice) -> Retained<NSUserNotification> {
    let note = NSUserNotification::new();
    note.setTitle(Some(&NSString::from_str(&notice.title)));
    note.setInformativeText(Some(&NSString::from_str(&notice.body)));
    note.setHasActionButton(false);
    // Let the OS store the destination with the alert; no per-turn callbacks
    // or in-memory lookup table survive delivery.
    if let Some(id) = &notice.agent_id {
        let agent = NSString::from_str(id);
        let info =
            NSDictionary::<NSString, AnyObject>::from_slices(&[ns_string!("agentId")], &[&agent]);
        // SAFETY: both key and value are immutable NSStrings.
        unsafe { note.setUserInfo(Some(&info)) };
    }
    note
}

fn destination(note: &NSUserNotification) -> Option<String> {
    let value = note.userInfo()?.objectForKey(ns_string!("agentId"))?;
    Some(value.downcast_ref::<NSString>()?.to_string())
}

pub(super) fn deliver(notice: &Notice) {
    NSUserNotificationCenter::defaultUserNotificationCenter()
        .deliverNotification(&notification(notice));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delayed_clicks_route_to_their_own_sessions_without_a_pending_list() {
        // Construct real Foundation notifications without posting test alerts.
        let notes: Vec<_> = (0..100)
            .map(|i| {
                notification(&Notice {
                    title: "同名".into(),
                    body: "跑完了".into(),
                    agent_id: Some(format!("agent-{i}")),
                })
            })
            .collect();
        for (i, note) in notes.iter().enumerate().rev() {
            assert_eq!(destination(note), Some(format!("agent-{i}")));
        }
        assert_eq!(destination(&NSUserNotification::new()), None);
    }
}
