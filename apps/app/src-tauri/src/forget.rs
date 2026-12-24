//! Forgetting the paired hub: its uses end first, then this device's secrets are deleted.

use std::time::Duration;

use crate::trust::{HubTrust, TrustError, Trusted};

/// Requests and streams stop at their next step; one that does not is a fault to report.
const ENDING: Duration = Duration::from_secs(5);

impl HubTrust {
    /// Deletes this profile's keys, hub pin and pairing, and checks that they are gone. The hub
    /// master key and other profiles have their own records and keep them.
    ///
    /// From the first step on nothing is admitted. When a step fails, that stays so and calling
    /// this again finishes the work.
    pub async fn forget(&self) -> Result<(), TrustError> {
        let turn = self.turn().await;
        tokio::time::timeout(ENDING, self.fence(&turn))
            .await
            .map_err(|_| TrustError::Forgetting)?;
        self.finish(turn, |shared| {
            shared.store.native().forget_identity()?;
            shared.publish(Trusted::Nobody);
            Ok(())
        })
        .await
    }
}

#[cfg(test)]
mod tests;
