/* global getProviderNameByItemId */
/* eslint-disable no-unused-vars, no-param-reassign */

/**
 * Local-only track metadata overrides.
 *
 * Stored in localStorage so it survives reloads, exported with the regular
 * backup and never written back to the music platforms.
 * Shape: { "<source>:<track id>": { title?, artist?, album?, img_url?, lyric? } }
 */
const TrackMeta = {
  STORAGE_KEY: 'track-overrides',
  FIELDS: ['title', 'artist', 'album', 'img_url', 'lyric'],

  keyOf(track) {
    if (!track || !track.id) {
      return '';
    }
    const source = track.source || getProviderNameByItemId(track.id) || '';
    return `${source}:${track.id}`;
  },

  all() {
    const stored = localStorage.getObject(this.STORAGE_KEY);
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
      return {};
    }
    return stored;
  },

  get(track) {
    const key = this.keyOf(track);
    if (!key) {
      return null;
    }
    return this.all()[key] || null;
  },

  persist(overrides) {
    localStorage.setObject(this.STORAGE_KEY, overrides);
  },

  /**
   * Only plain http(s) urls are allowed. The extension holds broad host
   * permissions, so an edited cover url must not turn into a `javascript:` or
   * `data:` payload that the template later renders.
   */
  isFetchableUrl(value) {
    if (typeof value !== 'string' || value.trim() === '') {
      return false;
    }
    try {
      const { protocol } = new URL(value.trim());
      return protocol === 'http:' || protocol === 'https:';
    } catch (e) {
      return false;
    }
  },

  set(track, patch) {
    const key = this.keyOf(track);
    if (!key) {
      return;
    }
    const overrides = this.all();
    const next = {};
    this.FIELDS.forEach((field) => {
      const value = patch[field];
      if (typeof value !== 'string' || value.trim() === '') {
        return;
      }
      if (field === 'img_url' && !this.isFetchableUrl(value)) {
        return;
      }
      next[field] = value.trim();
    });
    if (Object.keys(next).length === 0) {
      delete overrides[key];
    } else {
      overrides[key] = next;
    }
    this.persist(overrides);
  },

  clear(track) {
    const key = this.keyOf(track);
    if (!key) {
      return;
    }
    const overrides = this.all();
    delete overrides[key];
    this.persist(overrides);
  },

  restore(track) {
    if (!track) {
      return track;
    }
    if (track.metaOriginal) {
      Object.keys(track.metaOriginal).forEach((field) => {
        track[field] = track.metaOriginal[field];
      });
      delete track.metaOriginal;
    }
    delete track.metaOverride;
    return track;
  },

  /**
   * Merge the stored override into the given track object (mutates in place so
   * that drag & drop and queue identity keep working).
   */
  apply(track) {
    if (!track) {
      return track;
    }
    const override = this.get(track);
    if (!override) {
      return this.restore(track);
    }
    if (!track.metaOriginal) {
      track.metaOriginal = {
        title: track.title,
        artist: track.artist,
        album: track.album,
        img_url: track.img_url,
      };
    }
    this.FIELDS.forEach((field) => {
      if (field === 'lyric') {
        return;
      }
      if (override[field] !== undefined) {
        track[field] = override[field];
        return;
      }
      // The field was cleared since the last edit: fall back to the original
      // value instead of keeping the stale override on screen.
      if (track.metaOriginal && track.metaOriginal[field] !== undefined) {
        track[field] = track.metaOriginal[field];
      }
    });
    return track;
  },

  applyAll(tracks) {
    (tracks || []).forEach((track) => this.apply(track));
    return tracks;
  },

  /**
   * Drop the fields that only make sense in memory. Call this before a track is
   * written to localStorage, otherwise the check dots come back after a reload
   * even though they are documented as session scoped.
   */
  stripInternal(track) {
    if (!track) {
      return track;
    }
    delete track.probeState;
    delete track.metaOriginal;
    delete track.metaOverride;
    return track;
  },

  /**
   * Same as `stripInternal`, for a whole playlist. Returns a copy so that the
   * object still used by the ui keeps its in-memory state.
   */
  stripPlaylist(playlist) {
    if (!playlist || !Array.isArray(playlist.tracks)) {
      return playlist;
    }
    return {
      ...playlist,
      tracks: playlist.tracks.map((track) => this.stripInternal({ ...track })),
    };
  },

  /**
   * Lyric text override. Empty string means "use the platform lyric".
   */
  lyric(track) {
    const override = this.get(track);
    return (override && override.lyric) || '';
  },
};
