// The Windows updater can exit the host without running async destructors.
// Only Link goes into this job. The independent node must outlive the desktop.
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::sync::OnceLock;
use windows::Win32::{Foundation::HANDLE, System::JobObjects::*};

fn job() -> windows::core::Result<OwnedHandle> {
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: the new unnamed handle has one owner and is not inheritable.
    unsafe {
        let handle = CreateJobObjectW(None, None)?;
        let owned = OwnedHandle::from_raw_handle(handle.0);
        SetInformationJobObject(
            handle,
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            std::mem::size_of_val(&limits) as u32,
        )?;
        Ok(owned)
    }
}

pub(super) fn attach(child: &tokio::process::Child) {
    static JOB: OnceLock<windows::core::Result<OwnedHandle>> = OnceLock::new();
    if let (Ok(job), Some(process)) = (JOB.get_or_init(self::job), child.raw_handle()) {
        // SAFETY: both handles remain owned for this call. Some managed PCs prohibit
        // nested jobs. The normal cancellation path still works in that case.
        let _ = unsafe { AssignProcessToJobObject(HANDLE(job.as_raw_handle()), HANDLE(process)) };
    }
}
