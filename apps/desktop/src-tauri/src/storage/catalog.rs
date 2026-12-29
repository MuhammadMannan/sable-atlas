//! The campaign catalog in the device database (docs/adr/0014). The rules for keeping it right
//! are in `packages/core/src/device/catalog.ts`. This makes sure that an entry is only written
//! by whoever holds its campaign's update lock.

use rusqlite::{OptionalExtension, Row, TransactionBehavior};
use serde::{Deserialize, Serialize};

use super::campaign::Result;
use super::commands::is_uuid;
use super::contents::{Archived, Note};
use super::device::Device;

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(deny_unknown_fields)]
pub struct Details {
    pub(super) name: Option<String>,
    pub(super) cover: Option<String>,
    pub(super) revisions: String,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Entry {
    pub(super) campaign_id: String,
    pub(super) state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) details: Option<Details>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewEntry {
    /// The table refuses anything but the three known states.
    state: String,
    details: Option<Details>,
}

const COLUMNS: &str = "SELECT campaign_id, state, name, cover, revisions FROM catalog";

pub(super) fn entry_from(row: &Row) -> rusqlite::Result<Entry> {
    let revisions: Option<String> = row.get(4)?;
    let (name, cover) = (row.get(2)?, row.get(3)?);
    Ok(Entry {
        campaign_id: row.get(0)?,
        state: row.get(1)?,
        details: revisions.map(|revisions| Details {
            name,
            cover,
            revisions,
        }),
    })
}

impl Device {
    pub fn entries(&self) -> Result<Vec<Entry>> {
        let mut statement = self
            .connection
            .prepare_cached(&format!("{COLUMNS} ORDER BY campaign_id"))?;
        let rows = statement.query_map([], entry_from)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Marks every finished entry and adds the unlisted campaigns, all or nothing. This needs
    /// no lock, because a mark only causes one more look at the campaign.
    pub fn mark_for_check(&mut self, campaign_ids: &[String]) -> Result<()> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute(
            "UPDATE catalog SET state = 'check' WHERE state = 'ready'",
            [],
        )?;
        for id in campaign_ids {
            transaction
                .prepare_cached(
                    "INSERT INTO catalog (campaign_id, state) VALUES (?1, 'check')
                     ON CONFLICT (campaign_id) DO NOTHING",
                )?
                .execute([id])?;
        }
        transaction.commit()?;
        Ok(())
    }

    /// None if someone else is changing this campaign, in this copy of the app or another.
    pub fn lock_entry(&mut self, campaign_id: &str) -> Result<Option<u32>> {
        let Some(lock) = self.try_update_lock(campaign_id)? else {
            return Ok(None);
        };
        self.last_token += 1;
        self.updating.insert(self.last_token, lock);
        Ok(Some(self.last_token))
    }

    pub fn unlock_entry(&mut self, token: u32) -> Result<()> {
        self.updating.remove(&token);
        Ok(())
    }

    /// The campaign that a token stands for, as long as its lock is held.
    fn locked(&self, token: u32) -> Result<&str> {
        let lock = self.updating.get(&token);
        let lock = lock.ok_or("The campaign's update lock isn't held.")?;
        Ok(&lock.campaign_id)
    }

    pub fn read_entry(&self, token: u32) -> Result<Option<Entry>> {
        let id = self.locked(token)?;
        Ok(self
            .connection
            .prepare_cached(&format!("{COLUMNS} WHERE campaign_id = ?1"))?
            .query_row([id], entry_from)
            .optional()?)
    }

    pub fn save_entry(&self, token: u32, entry: &NewEntry) -> Result<()> {
        let id = self.locked(token)?;
        let details = entry.details.as_ref();
        self.connection
            .prepare_cached(
                "INSERT INTO catalog (campaign_id, state, name, cover, revisions)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT (campaign_id) DO UPDATE SET state = excluded.state,
                     name = excluded.name, cover = excluded.cover,
                     revisions = excluded.revisions",
            )?
            .execute((
                id,
                &entry.state,
                details.and_then(|details| details.name.as_ref()),
                details.and_then(|details| details.cover.as_ref()),
                details.map(|details| &details.revisions),
            ))?;
        Ok(())
    }

    pub fn remove_entry(&self, token: u32) -> Result<()> {
        let id = self.locked(token)?;
        self.connection
            .execute("DELETE FROM catalog WHERE campaign_id = ?1", [id])?;
        Ok(())
    }

    pub fn notes(&self) -> Result<Vec<Note>> {
        let mut statement = self.connection.prepare_cached(
            "SELECT campaign_id, member_id, last_opened FROM notes ORDER BY campaign_id",
        )?;
        let rows = statement.query_map([], |row| {
            Ok(Note {
                campaign_id: row.get(0)?,
                member_id: row.get(1)?,
                last_opened: row.get(2)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn save_note(&self, note: &Note) -> Result<()> {
        if !is_uuid(&note.campaign_id) {
            return Err("The campaign ID isn't valid.".into());
        }
        self.connection
            .prepare_cached(
                "INSERT INTO notes (campaign_id, member_id, last_opened)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT (campaign_id) DO UPDATE SET
                     member_id = excluded.member_id,
                     last_opened = excluded.last_opened",
            )?
            .execute((&note.campaign_id, &note.member_id, &note.last_opened))?;
        Ok(())
    }

    pub fn archived(&self) -> Result<Vec<Archived>> {
        let mut statement = self.connection.prepare_cached(
            "SELECT campaign_id, member_id, archived_at FROM archived ORDER BY campaign_id, member_id",
        )?;
        let rows = statement.query_map([], |row| {
            Ok(Archived {
                campaign_id: row.get(0)?,
                member_id: row.get(1)?,
                archived_at: row.get(2)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn set_archived(
        &self,
        campaign_id: &str,
        member_id: &str,
        archived: bool,
        at: &str,
    ) -> Result<()> {
        if !is_uuid(campaign_id) {
            return Err("The campaign ID isn't valid.".into());
        }
        if archived {
            if at.is_empty() {
                return Err("An archive timestamp is required.".into());
            }
            self.connection
                .prepare_cached(
                    "INSERT INTO archived (campaign_id, member_id, archived_at)
                     VALUES (?1, ?2, ?3)
                     ON CONFLICT (campaign_id, member_id) DO UPDATE SET
                         archived_at = excluded.archived_at",
                )?
                .execute((campaign_id, member_id, at))?;
        } else {
            self.connection.execute(
                "DELETE FROM archived WHERE campaign_id = ?1 AND member_id = ?2",
                (campaign_id, member_id),
            )?;
        }
        Ok(())
    }
}
