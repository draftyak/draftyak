//! Work that lasts only as long as the matter it is for.

use std::{
    future::poll_fn,
    pin::pin,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    task::{Poll, Waker},
};

#[derive(Default)]
struct Shared {
    over: bool,
    waker: Option<Waker>,
}

/// All clones share one life. It ends once and for good, from any thread.
#[derive(Clone, Default)]
pub struct Life(Arc<Mutex<Shared>>);

impl Life {
    pub fn end(&self) {
        let waker = {
            let mut shared = self.lock();
            shared.over = true;
            shared.waker.take()
        };
        if let Some(waker) = waker {
            waker.wake();
        }
    }

    pub fn is_over(&self) -> bool {
        self.lock().over
    }

    /// Runs one piece of work at a time. When the life ends first, the work is dropped and its
    /// result, if any, is not returned.
    pub async fn run<T>(&self, work: impl Future<Output = T>) -> Option<T> {
        let mut work = pin!(work);
        poll_fn(|context| {
            {
                let mut shared = self.lock();
                if shared.over {
                    return Poll::Ready(None);
                }
                shared.waker = Some(context.waker().clone());
            }
            work.as_mut().poll(context).map(Some)
        })
        .await
        .filter(|_| !self.is_over())
    }

    fn lock(&self) -> MutexGuard<'_, Shared> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use std::{
        future::pending,
        sync::atomic::{AtomicBool, Ordering},
        time::Duration,
    };

    use super::Life;

    struct Dropped<'a>(&'a AtomicBool);
    impl Drop for Dropped<'_> {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Relaxed);
        }
    }

    #[tokio::test]
    async fn work_ends_with_its_life_and_is_dropped() {
        let (life, dropped) = (Life::default(), AtomicBool::new(false));
        assert_eq!(life.run(async { 7 }).await, Some(7));
        let ending = life.clone();
        let running = async {
            life.run(async {
                let _kept = Dropped(&dropped);
                pending::<()>().await
            })
            .await
        };
        let (ended, ()) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(running, async move {
                tokio::task::yield_now().await;
                std::thread::spawn(move || ending.end()).join().unwrap();
            })
        })
        .await
        .unwrap();
        assert_eq!(ended, None);
        assert!(dropped.load(Ordering::Relaxed));
        assert_eq!(life.run(async { 7 }).await, None);
    }

    #[tokio::test]
    async fn a_result_that_comes_with_the_end_is_not_returned() {
        let life = Life::default();
        let ending = life.clone();
        assert_eq!(life.run(async move { ending.end() }).await, None);
    }
}
