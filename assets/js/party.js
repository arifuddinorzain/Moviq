/**
 * Moviq — Watch Party & Cinema Seat POV Controller
 * Handles Live TV vs Watch Party chooser, room creation/joining,
 * cinema hall seat map with live seat-angle preview, and 3D auditorium seat POV.
 */

const WatchParty = {
    ROWS: ['A', 'B', 'C', 'D', 'E', 'F'],
    COLS: 10,
    AVATAR_COLORS: ['#ff0080', '#00f2fe', '#7928ca', '#fbbf24', '#10b981', '#f97316', '#ec4899'],

    userId: '',
    userName: '',
    avatarColor: '#ff0080',
    selectedMedia: null,
    room: null,
    pendingSeatId: null,
    mySeatId: null,
    currentStage: 'setup', // 'setup' | 'seats' | 'cinema'
    pollTimer: null,
    seenReactionIds: new Set(),
    activePlayerSignature: '',
    pickerMoviesCache: [],
    hostCurrentTime: 0,
    lastPlaybackSeq: 0,
    lastPlaybackHeartbeatAt: 0,
    playbackDebounceTimer: null,
    initialized: false,

    init() {
        if (this.initialized) return;
        this.initialized = true;

        this.loadUserIdentity();
        this.bindChooserEvents();
        this.bindPartyEvents();
        this.bindPlayerPostMessageListener();
    },

    ensureUserId() {
        if (this.userId && typeof this.userId === 'string' && this.userId.trim() !== '') {
            return this.userId;
        }
        try {
            let uid = sessionStorage.getItem('moviq_party_uid');
            if (!uid || !uid.trim()) {
                uid = 'u_' + Math.random().toString(36).substring(2, 10);
                sessionStorage.setItem('moviq_party_uid', uid);
            }
            this.userId = uid;
        } catch (e) {
            this.userId = 'u_' + Math.random().toString(36).substring(2, 10);
        }
        return this.userId;
    },

    markRoomAsOwned(code) {
        if (!code) return;
        const clean = String(code).toUpperCase().trim();
        this._ownedRooms = this._ownedRooms || new Set();
        this._ownedRooms.add(clean);
        try {
            const existing = JSON.parse(sessionStorage.getItem('moviq_party_owned_rooms') || '[]');
            const set = new Set(Array.isArray(existing) ? existing : []);
            set.add(clean);
            sessionStorage.setItem('moviq_party_owned_rooms', JSON.stringify(Array.from(set).slice(-30)));
        } catch (e) {}
    },

    didICreateRoom(code) {
        if (!code) return false;
        const clean = String(code).toUpperCase().trim();
        if (this._ownedRooms && this._ownedRooms.has(clean)) return true;
        try {
            const existing = JSON.parse(sessionStorage.getItem('moviq_party_owned_rooms') || '[]');
            return Array.isArray(existing) && existing.includes(clean);
        } catch (e) {
            return false;
        }
    },

    loadUserIdentity() {
        this.ensureUserId();
        try {
            const savedName = localStorage.getItem('moviq_party_name') || '';
            this.userName = savedName;

            let color = localStorage.getItem('moviq_party_color');
            if (!color) {
                color = this.AVATAR_COLORS[Math.floor(Math.random() * this.AVATAR_COLORS.length)];
                localStorage.setItem('moviq_party_color', color);
            }
            this.avatarColor = color;

            const hostInput = document.getElementById('partyHostNameInput');
            const joinInput = document.getElementById('partyJoinNameInput');
            if (hostInput && savedName) hostInput.value = savedName;
            if (joinInput && savedName) joinInput.value = savedName;
        } catch (e) {}
    },

    saveUserName(name) {
        const clean = (name || '').trim().slice(0, 24) || 'Guest';
        this.userName = clean;
        try {
            localStorage.setItem('moviq_party_name', clean);
        } catch (e) {}
        return clean;
    },

    bindChooserEvents() {
        const desktopLiveBtn = document.getElementById('navLiveChoiceBtn');
        const mobileLiveBtn = document.getElementById('mobileLiveChoiceBtn');
        const overlay = document.getElementById('liveChoiceModalOverlay');
        const closeBtn = document.getElementById('liveChoiceCloseBtn');
        const chooseLiveTv = document.getElementById('chooseLiveTvBtn');
        const chooseParty = document.getElementById('chooseWatchPartyBtn');

        const openChooser = (e) => {
            if (e) e.preventDefault();
            this.openLiveChoiceModal();
        };

        if (desktopLiveBtn) desktopLiveBtn.addEventListener('click', openChooser);
        if (mobileLiveBtn) mobileLiveBtn.addEventListener('click', openChooser);
        if (closeBtn) closeBtn.addEventListener('click', () => this.closeLiveChoiceModal());
        if (overlay) {
            overlay.addEventListener('click', (e) => {
                if (e.target === overlay) this.closeLiveChoiceModal();
            });
        }

        if (chooseLiveTv) {
            chooseLiveTv.addEventListener('click', () => {
                this.closeLiveChoiceModal();
                if (window.App && App.isWatchPage) {
                    window.location.href = 'index.php#livetv';
                } else {
                    window.location.hash = '#livetv';
                }
            });
        }

        if (chooseParty) {
            chooseParty.addEventListener('click', () => {
                this.closeLiveChoiceModal();
                if (window.App && App.isWatchPage) {
                    window.location.href = 'index.php#party';
                } else {
                    window.location.hash = '#party';
                }
            });
        }
    },

    openLiveChoiceModal() {
        const overlay = document.getElementById('liveChoiceModalOverlay');
        if (!overlay) return;
        overlay.classList.add('open');
        overlay.setAttribute('aria-hidden', 'false');
        document.body.classList.add('modal-open');
    },

    closeLiveChoiceModal() {
        const overlay = document.getElementById('liveChoiceModalOverlay');
        if (!overlay) return;
        overlay.classList.remove('open');
        overlay.setAttribute('aria-hidden', 'true');
        document.body.classList.remove('modal-open');
    },

    bindPartyEvents() {
        // Mode tabs: Create vs Join
        document.querySelectorAll('.party-mode-tab').forEach(tab => {
            tab.addEventListener('click', () => {
                document.querySelectorAll('.party-mode-tab').forEach(t => t.classList.remove('active'));
                tab.classList.add('active');
                const target = tab.dataset.partyTab;
                const createPanel = document.getElementById('partyCreatePanel');
                const joinPanel = document.getElementById('partyJoinPanel');
                if (createPanel) createPanel.classList.toggle('active', target === 'create');
                if (joinPanel) joinPanel.classList.toggle('active', target === 'join');
            });
        });

        // Movie search inside Party setup
        const searchInput = document.getElementById('partyMovieSearchInput');
        let searchTimer = null;
        if (searchInput) {
            searchInput.addEventListener('input', (e) => {
                const q = e.target.value.trim();
                clearTimeout(searchTimer);
                searchTimer = setTimeout(() => {
                    if (q.length >= 2) {
                        this.searchMoviesForPicker(q);
                    } else {
                        this.renderMoviePicker(this.pickerMoviesCache);
                    }
                }, 300);
            });
        }

        // Create Party Room
        const createBtn = document.getElementById('partyCreateRoomBtn');
        if (createBtn) {
            createBtn.addEventListener('click', () => this.createRoom());
        }

        // Join Party Room
        const joinBtn = document.getElementById('partyJoinRoomBtn');
        if (joinBtn) {
            joinBtn.addEventListener('click', () => this.joinRoomFromForm());
        }

        // Back to setup (Exit Room)
        const backBtn = document.getElementById('partyBackToSetupBtn');
        if (backBtn) {
            backBtn.addEventListener('click', () => {
                this.exitSeatFullscreen();
                this.stopCinemaPlayback();
                this.leaveCurrentSeat();
                this.stopPolling();
                this.room = null;
                this.mySeatId = null;
                this.pendingSeatId = null;
                this.setStage('setup');
                window.history.replaceState(null, '', '#party');
            });
        }

        // Stop playback cleanly if leaving/closing the page or navigating away
        if (!this._exitLifecycleBound) {
            this._exitLifecycleBound = true;
            const stopAllOnExit = () => {
                this.stopCinemaPlayback();
                this.stopPolling();
                if (window.Cinema3D) Cinema3D.stopLoop();
                const liveVideo = document.getElementById('liveTvVideoPlayer');
                if (liveVideo && !liveVideo.paused) {
                    try { liveVideo.pause(); } catch (_) {}
                }
                const trailerFrame = document.querySelector('#videoContainer iframe');
                if (trailerFrame) {
                    trailerFrame.src = 'about:blank';
                }
            };
            window.addEventListener('pagehide', stopAllOnExit);
            window.addEventListener('beforeunload', stopAllOnExit);
            window.addEventListener('pageshow', (e) => {
                if (e.persisted && this.room && this.currentStage === 'cinema' && window.location.hash.startsWith('#party')) {
                    this.enterCinemaView();
                    this.startPolling();
                }
            });
        }

        // Copy Invite Links
        const copyInviteBtn = document.getElementById('partyCopyInviteBtn');
        const cinemaCopyBtn = document.getElementById('partyCinemaCopyLinkBtn');
        if (copyInviteBtn) copyInviteBtn.addEventListener('click', () => this.copyInviteLink());
        if (cinemaCopyBtn) cinemaCopyBtn.addEventListener('click', () => this.copyInviteLink());

        // Take Seat & Enter Cinema
        const takeSeatBtn = document.getElementById('partyTakeSeatBtn');
        if (takeSeatBtn) {
            takeSeatBtn.addEventListener('click', () => this.confirmTakeSeat());
        }

        // Switch Seat inside Cinema (Top bar & HUD back button)
        const goBackToSeats = () => {
            this.exitSeatFullscreen();
            this.setStage('seats');
            this.renderSeatMap();
            if (this.mySeatId) {
                this.previewSeat(this.mySeatId);
            }
        };
        const switchSeatBtn = document.getElementById('partySwitchSeatBtn');
        const hudBackBtn = document.getElementById('partyHudBackBtn');
        const hudSwitchSeatBtn = document.getElementById('partyHudSwitchSeatBtn');
        if (switchSeatBtn) switchSeatBtn.addEventListener('click', goBackToSeats);
        if (hudBackBtn) hudBackBtn.addEventListener('click', goBackToSeats);
        if (hudSwitchSeatBtn) hudSwitchSeatBtn.addEventListener('click', goBackToSeats);

        // Fullscreen Seat Angle Toggle
        const hudFullscreenBtn = document.getElementById('partyHudFullscreenBtn');
        if (hudFullscreenBtn) {
            hudFullscreenBtn.addEventListener('click', () => this.toggleSeatFullscreen());
        }
        if (!this._fullscreenBound) {
            this._fullscreenBound = true;
            const onFsChange = () => this.syncSeatFullscreenUI();
            document.addEventListener('fullscreenchange', onFsChange);
            document.addEventListener('webkitfullscreenchange', onFsChange);
        }

        // Recenter 3D Camera on Screen
        const recenterBtn = document.getElementById('partyRecenterBtn');
        if (recenterBtn) {
            recenterBtn.addEventListener('click', () => {
                if (window.Cinema3D) Cinema3D.recenterCamera();
            });
        }

        // Lights Off & Focus Screen (synced between topbar and cinema HUD)
        const lightsBtn = document.getElementById('partyLightsBtn');
        const hudLightsBtn = document.getElementById('partyHudLightsBtn');
        const toggleTheaterLights = () => {
            const stage = document.getElementById('partyAuditoriumStage');
            if (!stage) return;
            const isOff = stage.classList.toggle('lights-off');
            if (lightsBtn) lightsBtn.classList.toggle('active', isOff);
            if (hudLightsBtn) hudLightsBtn.classList.toggle('active', isOff);
            if (window.Cinema3D) Cinema3D.setLightsOff(isOff);
        };
        if (lightsBtn) lightsBtn.addEventListener('click', toggleTheaterLights);
        if (hudLightsBtn) hudLightsBtn.addEventListener('click', toggleTheaterLights);

        const syncFocusScreenUI = (isFocus) => {
            const expandBtn = document.getElementById('partyExpandScreenBtn');
            const hudFocusBtn = document.getElementById('partyHudFocusBtn');
            if (expandBtn) {
                expandBtn.classList.toggle('active', isFocus);
                expandBtn.innerHTML = isFocus
                    ? '<i class="fa-solid fa-compress"></i> <span>3D Seat View</span>'
                    : '<i class="fa-solid fa-expand"></i> <span>Focus Screen</span>';
            }
            if (hudFocusBtn) {
                hudFocusBtn.classList.toggle('active', isFocus);
                hudFocusBtn.title = isFocus ? '3D Seat View' : 'Focus Screen';
                hudFocusBtn.innerHTML = isFocus
                    ? '<i class="fa-solid fa-couch"></i>'
                    : '<i class="fa-solid fa-tv"></i>';
            }
        };

        // Toggle Live Chat Drawer
        const toggleChatDrawer = (forceOpen = null) => {
            const ws = document.getElementById('partyCinemaWorkspace');
            const toggleBtn = document.getElementById('partyChatToggleBtn');
            const hudChatBtn = document.getElementById('partyHudChatBtn');
            if (!ws) return;
            const collapsed = forceOpen === true ? false : (forceOpen === false ? true : !ws.classList.contains('chat-collapsed'));
            ws.classList.toggle('chat-collapsed', collapsed);
            if (!collapsed && ws.classList.contains('focus-screen')) {
                ws.classList.remove('focus-screen');
                syncFocusScreenUI(false);
                if (window.Cinema3D) Cinema3D.setFocusScreen(false, this.mySeatId);
            }
            if (toggleBtn) toggleBtn.classList.toggle('active', !collapsed);
            if (hudChatBtn) hudChatBtn.classList.toggle('active', !collapsed);
            if (!collapsed) {
                setTimeout(() => {
                    const chatInput = document.getElementById('partyChatInput');
                    if (chatInput && !Api.isTabletOrMobile()) chatInput.focus();
                }, 80);
            }
            setTimeout(() => {
                if (window.Cinema3D) Cinema3D.handleResize();
            }, 60);
        };
        const chatToggleBtn = document.getElementById('partyChatToggleBtn');
        const hudChatBtn = document.getElementById('partyHudChatBtn');
        const chatCloseBtn = document.getElementById('partyChatCloseBtn');
        if (chatToggleBtn) chatToggleBtn.addEventListener('click', () => toggleChatDrawer());
        if (hudChatBtn) hudChatBtn.addEventListener('click', () => toggleChatDrawer());
        if (chatCloseBtn) chatCloseBtn.addEventListener('click', () => toggleChatDrawer(false));

        const toggleFocusScreen = () => {
            const ws = document.getElementById('partyCinemaWorkspace');
            if (!ws) return;
            const isFocus = ws.classList.toggle('focus-screen');
            syncFocusScreenUI(isFocus);
            if (window.Cinema3D) Cinema3D.setFocusScreen(isFocus, this.mySeatId);
        };
        const expandBtn = document.getElementById('partyExpandScreenBtn');
        const hudFocusBtn = document.getElementById('partyHudFocusBtn');
        if (expandBtn) expandBtn.addEventListener('click', toggleFocusScreen);
        if (hudFocusBtn) hudFocusBtn.addEventListener('click', toggleFocusScreen);

        // Server Switcher Pills (Host / Room Creator only)
        document.querySelectorAll('#partyServerPills .server-pill').forEach(pill => {
            pill.addEventListener('click', async () => {
                const srv = pill.dataset.server;
                if (!srv || !this.room) return;
                if (!this.isHost()) {
                    if (window.App) App.showToast('Only the room creator can change the stream server.', 'info');
                    return;
                }
                if (srv === 'trailer' && (!this.room.media || !this.room.media.trailer_key)) {
                    if (window.App) App.showToast('Official YouTube trailer unavailable for this title.', 'info');
                    return;
                }
                const res = await Api.post('party_update_server', {
                    code: this.room.code,
                    userId: this.ensureUserId(),
                    name: this.userName || 'Host',
                    server: srv,
                    m: this.room.media ? this.room.media.id : '',
                    t: this.room.media ? this.room.media.type : 'movie',
                    hostClaim: this.didICreateRoom(this.room.code) ? 1 : 0
                });
                if (!res || !res.success) {
                    if (window.App) App.showToast((res && res.error) || 'Failed to switch stream server.', 'info');
                    return;
                }
                this.room.server = srv;
                this.syncServerPills();
                this.updateCinemaPlayer(true);
            });
        });

        // Host Play / Pause Control (auto-syncs all joiners to creator's current timestamp on Play)
        const hostPlayPauseBtn = document.getElementById('partyHostPlayPauseBtn');
        if (hostPlayPauseBtn) {
            hostPlayPauseBtn.addEventListener('click', () => {
                if (!this.room || !this.isHost()) return;
                const currStatus = (this.room.playback && this.room.playback.status) || 'playing';
                const nextStatus = currStatus === 'paused' ? 'playing' : 'paused';
                this.sendHostPlayback(nextStatus, this.hostCurrentTime, true, false, true);
            });
        }

        const guestResyncBtn = document.getElementById('partyGuestResyncBtn');
        if (guestResyncBtn) {
            guestResyncBtn.addEventListener('click', () => {
                if (!this.room || this.isHost()) return;
                this.applyPlaybackState(this.room, true);
                if (window.App) App.showToast('Resynced to Host timestamp.', 'success');
            });
        }

        // Quick Emoji Reactions (both chat bar & cinema bottom HUD)
        document.querySelectorAll('.party-reaction-bar .reaction-btn, .cinema-quick-reacts .reaction-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const emoji = btn.dataset.emoji;
                if (emoji) this.sendChatOrReaction(emoji, 'reaction');
            });
        });

        // Chat Form Submit
        const chatForm = document.getElementById('partyChatForm');
        if (chatForm) {
            chatForm.addEventListener('submit', (e) => {
                e.preventDefault();
                const input = document.getElementById('partyChatInput');
                if (!input) return;
                const text = input.value.trim();
                if (!text) return;
                input.value = '';
                this.sendChatOrReaction(text, 'chat');
            });
        }
    },

    /**
     * Called by App router when navigating to #party
     */
    async onEnterPartyView(params) {
        this.init();

        const roomCode = params ? (params.get('room') || '').trim().toUpperCase() : '';
        const fallbackMovieId = params ? (params.get('m') || '') : '';
        const fallbackType = params ? (params.get('t') || 'movie') : 'movie';

        if (roomCode) {
            await this.joinRoomByCode(roomCode, fallbackMovieId, fallbackType);
            return;
        }

        if (this.room && this.currentStage !== 'setup') {
            this.startPolling();
            if (this.currentStage === 'cinema') {
                await this.enterCinemaView();
            }
            return;
        }

        this.setStage('setup');
        await this.loadDefaultPickerMovies();
    },

    stopCinemaPlayback() {
        this.sendYouTubeCommand('stopVideo');
        this.sendYouTubeCommand('pauseVideo');
        const frame = document.getElementById('partyMoviePlayerFrame');
        if (frame) {
            const currSrc = frame.getAttribute('src') || '';
            if (currSrc && currSrc !== 'about:blank') {
                frame.setAttribute('src', 'about:blank');
                frame.src = 'about:blank';
            }
        }
        this.activePlayerSignature = '';
    },

    /**
     * Called by App.switchView when leaving #party
     */
    onLeavePartyView() {
        this.exitSeatFullscreen();
        this.stopPolling();
        if (window.Cinema3D) Cinema3D.stopLoop();
        this.stopCinemaPlayback();
    },

    isSeatFullscreenActive() {
        const ws = document.getElementById('partyCinemaWorkspace');
        if (!ws) return false;
        const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
        return fsEl === ws || ws.classList.contains('cinema-fullscreen-fallback');
    },

    syncSeatFullscreenUI() {
        const btn = document.getElementById('partyHudFullscreenBtn');
        const ws = document.getElementById('partyCinemaWorkspace');
        const isActive = this.isSeatFullscreenActive();
        if (!document.fullscreenElement && !document.webkitFullscreenElement && ws && !ws.classList.contains('cinema-fullscreen-fallback')) {
            document.body.classList.remove('cinema-seat-fullscreen-open');
        }
        if (btn) {
            btn.classList.toggle('active', isActive);
            btn.title = isActive ? 'Exit Fullscreen' : 'Fullscreen Seat View';
            btn.setAttribute('aria-label', isActive ? 'Exit Fullscreen' : 'Toggle Fullscreen');
            btn.innerHTML = isActive
                ? '<i class="fa-solid fa-compress"></i>'
                : '<i class="fa-solid fa-expand"></i>';
        }
        if (window.Cinema3D) {
            Cinema3D.handleResize();
            setTimeout(() => Cinema3D.handleResize(), 80);
            setTimeout(() => Cinema3D.handleResize(), 240);
        }
    },

    async toggleSeatFullscreen() {
        const ws = document.getElementById('partyCinemaWorkspace');
        if (!ws) return;

        if (this.isSeatFullscreenActive()) {
            this.exitSeatFullscreen();
            return;
        }

        const reqFs = ws.requestFullscreen || ws.webkitRequestFullscreen;
        if (typeof reqFs === 'function') {
            try {
                await reqFs.call(ws);
                this.syncSeatFullscreenUI();
                return;
            } catch (_) {
                // Fall through to viewport fixed fullscreen fallback (e.g. iOS Safari)
            }
        }

        ws.classList.add('cinema-fullscreen-fallback');
        document.body.classList.add('cinema-seat-fullscreen-open');
        this.syncSeatFullscreenUI();
    },

    exitSeatFullscreen() {
        const ws = document.getElementById('partyCinemaWorkspace');
        if (ws) ws.classList.remove('cinema-fullscreen-fallback');
        document.body.classList.remove('cinema-seat-fullscreen-open');

        const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
        if (fsEl && fsEl === ws) {
            const exitFs = document.exitFullscreen || document.webkitExitFullscreen;
            if (typeof exitFs === 'function') {
                Promise.resolve(exitFs.call(document)).catch(() => {});
            }
        }
        this.syncSeatFullscreenUI();
    },

    setStage(stage) {
        if (stage !== 'cinema') {
            this.exitSeatFullscreen();
        }
        this.currentStage = stage;
        document.querySelectorAll('#partyView .party-stage').forEach(el => el.classList.remove('active'));
        const map = {
            setup: 'partyStageSetup',
            seats: 'partyStageSeats',
            cinema: 'partyStageCinema'
        };
        const target = document.getElementById(map[stage]);
        if (target) target.classList.add('active');

        if (stage !== 'cinema') {
            if (window.Cinema3D) Cinema3D.stopLoop();
            this.stopCinemaPlayback();
        }
    },

    async loadDefaultPickerMovies() {
        const grid = document.getElementById('partyMoviePickerGrid');
        if (!grid) return;

        if (this.pickerMoviesCache.length > 0) {
            this.renderMoviePicker(this.pickerMoviesCache);
            return;
        }

        grid.innerHTML = '<div class="party-picker-loading"><div class="spinner-ring"></div><span>Loading popular movies...</span></div>';
        const data = await Api.getTrending('all', 'day', 1);
        const items = (data && data.results ? data.results : []).filter(i => i.media_type !== 'person').slice(0, 16);
        this.pickerMoviesCache = items;
        this.renderMoviePicker(items);
    },

    async searchMoviesForPicker(query) {
        const grid = document.getElementById('partyMoviePickerGrid');
        if (!grid) return;
        grid.innerHTML = '<div class="party-picker-loading"><div class="spinner-ring"></div><span>Searching movies...</span></div>';
        const data = await Api.search(query, 'multi', 1);
        const items = (data && data.results ? data.results : []).filter(i => i.media_type !== 'person' && (i.poster_path || i.backdrop_path)).slice(0, 16);
        this.renderMoviePicker(items);
    },

    renderMoviePicker(items) {
        const grid = document.getElementById('partyMoviePickerGrid');
        if (!grid) return;

        if (!items || items.length === 0) {
            grid.innerHTML = '<p class="party-picker-empty">No movies found. Try searching another title.</p>';
            return;
        }

        grid.innerHTML = '';
        items.forEach(item => {
            const type = item.media_type || (item.first_air_date ? 'tv' : 'movie');
            const title = item.title || item.name || 'Untitled';
            const year = Api.formatYear(item.release_date || item.first_air_date);
            const rating = item.vote_average ? Number(item.vote_average).toFixed(1) : 'N/A';
            const poster = Api.getPosterUrl(item.poster_path, 'w185');
            const isSelected = this.selectedMedia && String(this.selectedMedia.id) === String(item.id) && this.selectedMedia.type === type;

            const card = document.createElement('button');
            card.type = 'button';
            card.className = `party-pick-card ${isSelected ? 'selected' : ''}`;
            card.innerHTML = `
                <div class="pick-poster-wrap">
                    <img src="${poster}" alt="${title.replace(/"/g, '&quot;')}" loading="lazy" decoding="async" onerror="this.src=Api.getPosterPlaceholder();">
                    <span class="pick-check-badge"><i class="fa-solid fa-check"></i></span>
                    <span class="pick-rating">⭐ ${rating}</span>
                </div>
                <div class="pick-info">
                    <strong class="pick-title">${title}</strong>
                    <span class="pick-meta">${type === 'tv' ? 'TV' : 'Movie'} &bull; ${year}</span>
                </div>
            `;

            card.addEventListener('click', () => {
                this.selectMedia({
                    id: item.id,
                    type,
                    title,
                    poster_path: item.poster_path || '',
                    backdrop_path: item.backdrop_path || '',
                    release_date: item.release_date || item.first_air_date || '',
                    vote_average: item.vote_average || 0
                });
                grid.querySelectorAll('.party-pick-card').forEach(c => c.classList.remove('selected'));
                card.classList.add('selected');
            });

            grid.appendChild(card);
        });
    },

    selectMedia(media) {
        this.selectedMedia = media;
        const emptyEl = document.getElementById('partySelectedEmpty');
        const previewEl = document.getElementById('partySelectedPreview');
        const posterEl = document.getElementById('partySelectedPoster');
        const typeEl = document.getElementById('partySelectedType');
        const titleEl = document.getElementById('partySelectedTitle');
        const yearEl = document.getElementById('partySelectedYear');
        const createBtn = document.getElementById('partyCreateRoomBtn');

        if (emptyEl) emptyEl.style.display = 'none';
        if (previewEl) previewEl.style.display = 'flex';
        if (posterEl) posterEl.src = Api.getPosterUrl(media.poster_path, 'w185');
        if (typeEl) typeEl.textContent = media.type === 'tv' ? 'TV SERIES' : 'MOVIE';
        if (titleEl) titleEl.textContent = media.title;
        if (yearEl) {
            const yr = Api.formatYear(media.release_date);
            const rt = media.vote_average ? Number(media.vote_average).toFixed(1) : 'N/A';
            yearEl.textContent = `${yr} • ⭐ ${rt}`;
        }
        if (createBtn) createBtn.disabled = false;
    },

    async createRoom() {
        if (!this.selectedMedia) {
            if (window.App) App.showToast('Please select a movie first!', 'info');
            return;
        }

        const hostInput = document.getElementById('partyHostNameInput');
        const roomInput = document.getElementById('partyRoomNameInput');
        const createBtn = document.getElementById('partyCreateRoomBtn');

        const hostName = this.saveUserName(hostInput ? hostInput.value : 'Host');
        const roomName = roomInput ? roomInput.value.trim() : '';
        const uid = this.ensureUserId();

        if (createBtn) {
            createBtn.disabled = true;
            createBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> <span>Creating Room...</span>';
        }

        const res = await Api.post('party_create', {
            userId: uid,
            hostName,
            roomName,
            mediaId: this.selectedMedia.id,
            mediaType: this.selectedMedia.type,
            title: this.selectedMedia.title,
            posterPath: this.selectedMedia.poster_path,
            backdropPath: this.selectedMedia.backdrop_path
        });

        if (createBtn) {
            createBtn.disabled = false;
            createBtn.innerHTML = '<i class="fa-solid fa-couch"></i> <span>Create Party Room &amp; Choose Seat</span>';
        }

        if (!res || !res.success || !res.data) {
            if (window.App) App.showToast((res && res.error) || 'Failed to create Watch Party room.', 'info');
            return;
        }

        if (res.data.hostId) {
            this.userId = res.data.hostId;
            try { sessionStorage.setItem('moviq_party_uid', this.userId); } catch (e) {}
        }
        this.markRoomAsOwned(res.data.code);

        this.enterRoomSeatSelection(res.data);
        if (window.App) App.showToast(`Room ${res.data.code} created! Pick your cinema seat.`, 'success');
    },

    async joinRoomFromForm() {
        const nameInput = document.getElementById('partyJoinNameInput');
        const codeInput = document.getElementById('partyJoinCodeInput');
        const code = (codeInput ? codeInput.value : '').trim().toUpperCase();

        if (!code || code.length < 4) {
            if (window.App) App.showToast('Please enter a valid room code.', 'info');
            return;
        }

        this.saveUserName(nameInput ? nameInput.value : 'Friend');
        await this.joinRoomByCode(code);
    },

    async joinRoomByCode(code, fallbackMovieId = '', fallbackType = 'movie') {
        if (!this.userName) {
            const hostInput = document.getElementById('partyHostNameInput');
            const fallbackName = (hostInput && hostInput.value.trim()) ? hostInput.value.trim() : `Guest_${this.userId.slice(-3).toUpperCase()}`;
            this.saveUserName(fallbackName);
        }

        const params = {
            code,
            userId: this.ensureUserId(),
            name: this.userName || 'Guest',
            hostClaim: this.didICreateRoom(code) ? 1 : 0
        };
        if (fallbackMovieId) {
            params.m = fallbackMovieId;
            params.t = fallbackType;
        }

        const data = await Api.request('party_get', params);
        if (!data) {
            if (window.App) App.showToast('Room not found or has expired.', 'info');
            this.setStage('setup');
            return;
        }

        this.enterRoomSeatSelection(data);
    },

    normalizeSeatsMap(seats) {
        if (!seats || Array.isArray(seats)) return {};
        return seats;
    },

    enterRoomSeatSelection(room) {
        this.room = room;
        this.room.seats = this.normalizeSeatsMap(room.seats);
        this.seenReactionIds = new Set((room.messages || []).map(m => m.id));
        this.lastRenderSignature = '';

        // Preload Three.js & preconnect stream host in background while user picks a seat
        if (window.Cinema3D) {
            Cinema3D.ensureThreeLoaded().catch(() => {});
        }
        this.preconnectStreamHost();

        // Update URL cleanly with shareable room + media parameters
        const shareHash = `#party?room=${encodeURIComponent(room.code)}&m=${encodeURIComponent(room.media.id)}&t=${encodeURIComponent(room.media.type)}`;
        window.history.replaceState(null, '', shareHash);

        // Find if user already has a seat in this room
        this.mySeatId = null;
        Object.entries(this.room.seats).forEach(([sId, info]) => {
            if (info.userId === this.userId) {
                this.mySeatId = sId;
            }
        });
        this.pendingSeatId = this.mySeatId;

        this.updateRoomHeaders();
        this.setStage('seats');
        this.renderSeatMap();
        if (this.pendingSeatId) {
            this.previewSeat(this.pendingSeatId);
        } else {
            this.resetSeatPreview();
        }
        this.startPolling();
    },

    updateRoomHeaders() {
        if (!this.room) return;
        const m = this.room.media || {};
        const nameEl = document.getElementById('partySeatRoomName');
        const titleEl = document.getElementById('partySeatMovieTitle');
        const codeEl = document.getElementById('partyRoomCodeDisplay');
        const screenLabel = document.getElementById('partySeatMapScreenTitle');
        const cinemaTitle = document.getElementById('partyCinemaMovieTitle');
        const cinemaCode = document.getElementById('partyCinemaCode');

        if (nameEl) nameEl.textContent = this.room.roomName || 'Watch Party';
        if (titleEl) titleEl.textContent = m.title || 'Movie Night';
        if (codeEl) codeEl.textContent = this.room.code;
        if (screenLabel) screenLabel.textContent = (m.title || 'MOVIE').toUpperCase();
        if (cinemaTitle) cinemaTitle.textContent = m.title || 'Movie Night';
        if (cinemaCode) cinemaCode.textContent = this.room.code;
    },

    getSeatGeometry(seatId) {
        const rowLetter = seatId.charAt(0);
        const col = parseInt(seatId.slice(1), 10) || 5;
        const rowIndex = Math.max(0, this.ROWS.indexOf(rowLetter)); // 0 (A) .. 5 (F)

        // Horizontal offset from center aisle (between 5 and 6 => 5.5)
        const colOffset = col - 5.5; // -4.5 (far left) .. +4.5 (far right)
        const rotateY = Number((-colOffset * 3.4).toFixed(2)); // deg
        const shiftX = Number((-colOffset * 2.2).toFixed(2)); // %
        // Row scale & vertical tilt
        const scales = [1.10, 1.04, 1.00, 0.96, 0.91, 0.87];
        const tilts = [4.5, 2.2, 0.4, -0.8, -1.8, -2.6];
        const scale = scales[rowIndex] || 1;
        const rotateX = tilts[rowIndex] || 0;

        let zoneLabel = 'Center Ideal';
        if (rowIndex <= 1) zoneLabel = 'Front Row';
        else if (rowIndex >= 4) zoneLabel = 'Back Row';
        else if (col >= 3 && col <= 8) zoneLabel = 'Center Sweet Spot';

        let sideLabel = 'Center';
        if (col <= 3) sideLabel = 'Left Side';
        else if (col >= 8) sideLabel = 'Right Side';

        const distanceText = ['Very Close (Immersive)', 'Close', 'Ideal Distance', 'Comfortable', 'Wide View', 'Back Row (Full Hall View)'][rowIndex];
        const angleDeg = Math.round(Math.abs(colOffset * 4));
        const angleText = angleDeg <= 2 ? '0° (Dead Center)' : `${angleDeg}° (${colOffset < 0 ? 'From Left' : 'From Right'})`;

        return {
            seatId,
            rowLetter,
            rowIndex,
            col,
            colOffset,
            rotateY,
            rotateX,
            shiftX,
            scale,
            rowsAhead: rowIndex,
            zoneLabel: `${zoneLabel} • ${sideLabel}`,
            distanceText,
            angleText
        };
    },

    renderSeatMap() {
        const grid = document.getElementById('partySeatGrid');
        if (!grid || !this.room) return;
        const seats = this.normalizeSeatsMap(this.room.seats);
        grid.innerHTML = '';

        this.ROWS.forEach(rowLetter => {
            const rowEl = document.createElement('div');
            rowEl.className = 'cinema-seat-row';

            const rowLabelLeft = document.createElement('span');
            rowLabelLeft.className = 'seat-row-label';
            rowLabelLeft.textContent = rowLetter;
            rowEl.appendChild(rowLabelLeft);

            const seatsWrap = document.createElement('div');
            seatsWrap.className = 'seat-row-items';

            for (let col = 1; col <= this.COLS; col++) {
                if (col === 6) {
                    const aisle = document.createElement('div');
                    aisle.className = 'seat-aisle-gap';
                    seatsWrap.appendChild(aisle);
                }

                const seatId = `${rowLetter}${col}`;
                const occupant = seats[seatId];
                const isMine = occupant && occupant.userId === this.userId;
                const isOccupiedByOther = occupant && occupant.userId !== this.userId;
                const isSelected = this.pendingSeatId === seatId;
                const isSweetSpot = (rowLetter === 'C' || rowLetter === 'D') && col >= 3 && col <= 8;

                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'cinema-seat-btn';
                if (isSweetSpot) btn.classList.add('sweetspot');
                if (isOccupiedByOther) btn.classList.add('occupied');
                if (isMine || isSelected) btn.classList.add('selected');
                btn.dataset.seatId = seatId;

                if (occupant) {
                    const initials = (occupant.name || 'G').substring(0, 2).toUpperCase();
                    btn.style.setProperty('--seat-occupant-color', occupant.avatarColor || '#00f2fe');
                    btn.title = isMine ? `${seatId} (Your Seat)` : `${seatId} — ${occupant.name}`;
                    btn.innerHTML = `<span class="seat-occupant-initials">${initials}</span>`;
                } else {
                    btn.title = `Seat ${seatId}`;
                    btn.innerHTML = `<span class="seat-num">${col}</span>`;
                }

                btn.addEventListener('click', () => {
                    if (isOccupiedByOther) {
                        if (window.App) App.showToast(`Seat ${seatId} is already taken by ${occupant.name}.`, 'info');
                        return;
                    }
                    this.pendingSeatId = seatId;
                    grid.querySelectorAll('.cinema-seat-btn.selected').forEach(b => b.classList.remove('selected'));
                    btn.classList.add('selected');
                    this.previewSeat(seatId);
                });

                seatsWrap.appendChild(btn);
            }

            rowEl.appendChild(seatsWrap);

            const rowLabelRight = document.createElement('span');
            rowLabelRight.className = 'seat-row-label';
            rowLabelRight.textContent = rowLetter;
            rowEl.appendChild(rowLabelRight);

            grid.appendChild(rowEl);
        });

        this.renderLobbyFriends();
    },

    renderLobbyFriends() {
        const listEl = document.getElementById('partyLobbyFriendsList');
        const countEl = document.getElementById('partyLobbyCount');
        if (!listEl || !this.room) return;

        const seats = Object.values(this.normalizeSeatsMap(this.room.seats));
        if (countEl) countEl.textContent = seats.length;

        if (seats.length === 0) {
            listEl.innerHTML = '<span class="lobby-empty-text">No friends seated yet. Be the first to take a seat!</span>';
            return;
        }

        listEl.innerHTML = seats.map(s => `
            <span class="lobby-friend-chip ${s.userId === this.userId ? 'is-me' : ''}" style="--chip-color: ${s.avatarColor || '#ff0080'}">
                <span class="chip-avatar">${(s.name || 'G').substring(0, 1).toUpperCase()}</span>
                <span>${this.escapeHtml(s.name)}${s.userId === this.userId ? ' (You)' : ''}</span>
                <strong>${s.seatId}</strong>
            </span>
        `).join('');
    },

    resetSeatPreview() {
        const heading = document.getElementById('partyPreviewSeatHeading');
        const sub = document.getElementById('partyPreviewSeatSub');
        const angleEl = document.getElementById('miniPovAngle');
        const distEl = document.getElementById('miniPovDistance');
        const sitBtn = document.getElementById('partyTakeSeatBtn');
        const backdropEl = document.getElementById('miniPreviewBackdrop');
        const miniFrame = document.getElementById('miniScreenFrame');
        const frontSeatsEl = document.getElementById('miniFrontSeats');

        if (heading) heading.textContent = 'Choose Your Seat';
        if (sub) sub.textContent = 'Click any available seat on the cinema map to preview the screen perspective from that seat.';
        if (angleEl) angleEl.textContent = '--';
        if (distEl) distEl.textContent = '--';
        if (frontSeatsEl) frontSeatsEl.innerHTML = '';
        if (miniFrame) {
            miniFrame.style.transform = 'perspective(500px) rotateY(0deg) rotateX(0deg) scale(1)';
        }
        if (backdropEl && this.room && this.room.media) {
            const bg = this.room.media.backdrop_path
                ? Api.getBackdropUrl(this.room.media.backdrop_path, 'w780')
                : Api.getPosterUrl(this.room.media.poster_path, 'w342');
            backdropEl.src = bg;
        }
        if (sitBtn) {
            sitBtn.disabled = true;
            sitBtn.innerHTML = '<i class="fa-solid fa-couch"></i> <span>Select a Seat First</span>';
        }
    },

    previewSeat(seatId) {
        const g = this.getSeatGeometry(seatId);
        const heading = document.getElementById('partyPreviewSeatHeading');
        const sub = document.getElementById('partyPreviewSeatSub');
        const angleEl = document.getElementById('miniPovAngle');
        const distEl = document.getElementById('miniPovDistance');
        const sitBtn = document.getElementById('partyTakeSeatBtn');
        const miniFrame = document.getElementById('miniScreenFrame');
        const frontSeatsEl = document.getElementById('miniFrontSeats');
        const backdropEl = document.getElementById('miniPreviewBackdrop');

        if (heading) heading.textContent = `Seat ${seatId} — ${g.zoneLabel}`;
        if (sub) sub.textContent = `Screen view preview from Row ${g.rowLetter}, Seat ${g.col}.`;
        if (angleEl) angleEl.textContent = g.angleText;
        if (distEl) distEl.textContent = g.distanceText;

        if (backdropEl && this.room && this.room.media) {
            const bg = this.room.media.backdrop_path
                ? Api.getBackdropUrl(this.room.media.backdrop_path, 'w780')
                : Api.getPosterUrl(this.room.media.poster_path, 'w342');
            backdropEl.src = bg;
        }

        if (miniFrame) {
            miniFrame.style.transform = `perspective(520px) translateX(${g.shiftX}%) rotateY(${g.rotateY}deg) rotateX(${g.rotateX}deg) scale(${g.scale})`;
        }

        if (frontSeatsEl) {
            const seatsMap = this.normalizeSeatsMap(this.room ? this.room.seats : {});
            let rowsHtml = '';
            for (let r = 0; r < g.rowsAhead; r++) {
                const rowChar = this.ROWS[r];
                let dots = '';
                for (let c = 1; c <= this.COLS; c++) {
                    const sId = `${rowChar}${c}`;
                    const occ = seatsMap[sId];
                    dots += `<span class="mini-seat-dot ${occ ? 'has-friend' : ''}" ${occ ? `style="background:${occ.avatarColor || '#00f2fe'}"` : ''}></span>`;
                }
                rowsHtml += `<div class="mini-seat-row">${dots}</div>`;
            }
            frontSeatsEl.innerHTML = rowsHtml;
        }

        if (sitBtn) {
            sitBtn.disabled = false;
            sitBtn.innerHTML = `<i class="fa-solid fa-couch"></i> <span>Sit at ${seatId} &amp; Enter Cinema</span>`;
        }
    },

    async confirmTakeSeat() {
        if (!this.room || !this.pendingSeatId) return;
        const sitBtn = document.getElementById('partyTakeSeatBtn');
        if (sitBtn) {
            sitBtn.disabled = true;
            sitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> <span>Taking Seat...</span>';
        }

        const res = await Api.post('party_seat', {
            code: this.room.code,
            seatId: this.pendingSeatId,
            userId: this.ensureUserId(),
            name: this.userName || 'Guest',
            avatarColor: this.avatarColor,
            m: this.room.media ? this.room.media.id : '',
            t: this.room.media ? this.room.media.type : 'movie',
            hostClaim: this.didICreateRoom(this.room.code) ? 1 : 0
        });

        if (!res || !res.success || !res.data) {
            if (window.App) App.showToast((res && res.error) || 'Failed to reserve seat.', 'info');
            await this.pollRoomState();
            if (sitBtn) sitBtn.disabled = false;
            return;
        }

        this.room = res.data;
        this.room.seats = this.normalizeSeatsMap(this.room.seats);
        this.mySeatId = this.pendingSeatId;

        this.enterCinemaView();
        if (window.App) App.showToast(`You are now seated at ${this.mySeatId}! Enjoy the movie 🍿`, 'success');
    },

    async leaveCurrentSeat() {
        if (!this.room || !this.mySeatId) return;
        await Api.post('party_leave_seat', {
            code: this.room.code,
            userId: this.userId
        });
    },

    async enterCinemaView() {
        if (!this.room || !this.mySeatId) return;
        this.setStage('cinema');
        this.applyCinemaSeatPOV();
        this.renderAudienceStrip();
        this.renderChatMessages();
        this.syncServerPills();
        const initPlayback = this.room.playback || { status: 'playing', currentTime: 0, seq: 1 };
        this.lastPlaybackSeq = initPlayback.seq || 1;
        this.hostCurrentTime = initPlayback.currentTime || 0;
        this.applyPlaybackState(this.room, true);

        const viewport = document.getElementById('party3dViewport');
        const screenDom = document.getElementById('partyScreenDomWrapper');
        if (window.Cinema3D && viewport && screenDom) {
            const ok = await Cinema3D.mount(viewport, screenDom, this.mySeatId, this.room.seats || {});
            if (viewport) viewport.classList.toggle('fallback-2d', !ok);
        }
    },

    applyCinemaSeatPOV() {
        const g = this.getSeatGeometry(this.mySeatId);
        const stage = document.getElementById('partyAuditoriumStage');
        const seatBadge = document.getElementById('partyMySeatBadge');
        const hudSeatText = document.getElementById('partyHudSeatText');
        const angleBadge = document.getElementById('partyCinemaAngleBadge');

        if (stage) {
            stage.dataset.row = g.rowLetter;
            stage.dataset.side = g.col <= 3 ? 'left' : (g.col >= 8 ? 'right' : 'center');
        }

        if (seatBadge) {
            seatBadge.innerHTML = `<i class="fa-solid fa-couch"></i> <span>View from ${this.mySeatId}</span>`;
        }
        if (hudSeatText) {
            hudSeatText.textContent = `View from ${this.mySeatId}`;
        }
        if (angleBadge) {
            angleBadge.textContent = `${g.zoneLabel} (${g.angleText})`;
        }

        if (window.Cinema3D && Cinema3D.mounted) {
            Cinema3D.setSeatCamera(this.mySeatId, false);
        }
    },

    renderForegroundRows() {
        if (window.Cinema3D && Cinema3D.mounted && this.room) {
            Cinema3D.updateFriends(this.room.seats || {}, this.mySeatId);
        }
    },

    renderAudienceStrip() {
        const strip = document.getElementById('partySeatedFriendsStrip');
        const countEl = document.getElementById('partyChatAudienceCount');
        const toggleCountEl = document.getElementById('partyChatToggleCount');
        if (!this.room) return;

        const seats = Object.values(this.normalizeSeatsMap(this.room.seats));
        const total = Math.max(1, seats.length);
        if (countEl) countEl.textContent = total;
        if (toggleCountEl) toggleCountEl.textContent = total;
        if (!strip) return;

        strip.innerHTML = seats.map(s => `
            <div class="audience-seat-pill ${s.userId === this.userId ? 'is-me' : ''}">
                <span class="audience-dot" style="background:${s.avatarColor || '#ff0080'}"></span>
                <span>${this.escapeHtml(s.name)}</span>
                <strong>${s.seatId}</strong>
            </div>
        `).join('');
    },

    isHost() {
        this.ensureUserId();
        if (!this.room) return false;
        if (this.room.hostId && this.room.hostId === this.userId) return true;
        return this.room.hostId === 'shared' && this.didICreateRoom(this.room.code);
    },

    syncServerPills() {
        if (!this.room) return;
        const activeServer = this.room.server || 'vidlink';
        const host = this.isHost();
        const pillsWrap = document.getElementById('partyServerPills');
        const roleNote = document.getElementById('partyServerRoleNote');

        if (pillsWrap) {
            pillsWrap.classList.toggle('host-locked', !host);
        }

        document.querySelectorAll('#partyServerPills .server-pill').forEach(pill => {
            const isActive = pill.dataset.server === activeServer;
            pill.classList.toggle('active', isActive);
            pill.disabled = !host;
            if (!host) {
                pill.title = 'Only the room creator can change the stream server';
            } else {
                pill.removeAttribute('title');
            }
        });

        if (roleNote) {
            if (host) {
                roleNote.innerHTML = '<i class="fa-solid fa-crown"></i> Host Control';
                roleNote.className = 'party-server-role-note is-host';
            } else {
                const hostName = this.escapeHtml(this.room.hostName || 'Host');
                roleNote.innerHTML = `<i class="fa-solid fa-lock"></i> Controlled by ${hostName}`;
                roleNote.className = 'party-server-role-note is-guest';
            }
        }
    },

    getEmbedUrl(media, server, season = 1, episode = 1, startAt = 0) {
        const id = media.id;
        const type = media.type === 'tv' ? 'tv' : 'movie';
        const startSec = Math.max(0, Math.floor(Number(startAt) || 0));

        if (server === 'trailer' && media.trailer_key) {
            return `https://www.youtube.com/embed/${encodeURIComponent(media.trailer_key)}?autoplay=1&enablejsapi=1&rel=0&modestbranding=1${startSec > 0 ? `&start=${startSec}` : ''}`;
        }
        if (server === 'vidfast') {
            return type === 'tv'
                ? `https://vidfast.vc/tv/${id}/${season}/${episode}?autoPlay=true&theme=ff0080${startSec > 0 ? `&startAt=${startSec}` : ''}`
                : `https://vidfast.vc/movie/${id}?autoPlay=true&theme=ff0080${startSec > 0 ? `&startAt=${startSec}` : ''}`;
        }
        if (server === 'embedsu') {
            return type === 'tv'
                ? `https://embed.su/embed/tv/${id}/${season}/${episode}`
                : `https://embed.su/embed/movie/${id}`;
        }
        if (server === 'vidsrc') {
            return type === 'tv'
                ? `https://vidsrc.to/embed/tv/${id}/${season}/${episode}`
                : `https://vidsrc.to/embed/movie/${id}`;
        }
        // Default: vidlink
        return type === 'tv'
            ? `https://vidlink.pro/tv/${id}/${season}/${episode}?primaryColor=ff0080&secondaryColor=7928ca&iconColor=ff0080&muted=false&volume=1&autoplay=true${startSec > 0 ? `&startAt=${startSec}` : ''}`
            : `https://vidlink.pro/movie/${id}?primaryColor=ff0080&secondaryColor=7928ca&iconColor=ff0080&muted=false&volume=1&autoplay=true${startSec > 0 ? `&startAt=${startSec}` : ''}`;
    },

    updateCinemaPlayer(forceReload = false, startAt = 0) {
        if (!this.room || !this.room.media) return;
        const frame = document.getElementById('partyMoviePlayerFrame');
        if (!frame) return;

        const srv = this.room.server || 'vidlink';
        if (srv === 'trailer' && !this.room.media.trailer_key) {
            if (window.App) App.showToast('Official YouTube trailer unavailable for this title, staying on movie server.', 'info');
            return;
        }

        const sig = `${this.room.code}:${this.room.media.id}:${this.room.media.type}:${srv}`;
        if (!forceReload && this.activePlayerSignature === sig) return;

        this.activePlayerSignature = sig;
        frame.src = this.getEmbedUrl(this.room.media, srv, this.room.season || 1, this.room.episode || 1, startAt);
    },

    formatClock(sec) {
        const s = Math.max(0, Math.floor(Number(sec) || 0));
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        const r = s % 60;
        const mm = String(m).padStart(2, '0');
        const ss = String(r).padStart(2, '0');
        return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
    },

    sendYouTubeCommand(func, args = []) {
        const frame = document.getElementById('partyMoviePlayerFrame');
        if (!frame || !frame.contentWindow) return;
        frame.contentWindow.postMessage(JSON.stringify({
            event: 'command',
            func,
            args
        }), '*');
    },

    bindPlayerPostMessageListener() {
        window.addEventListener('message', (event) => {
            if (this.currentStage !== 'cinema' || !this.room) return;
            const origin = event.origin || '';
            if (!origin.includes('vidlink.pro') && !origin.includes('vidfast.vc')) return;

            let payload = event.data;
            if (typeof payload === 'string') {
                try {
                    payload = JSON.parse(payload);
                } catch (e) {
                    return;
                }
            }
            if (!payload || typeof payload !== 'object') return;

            const evName = payload.event || payload.type || '';
            const rawData = payload.data;
            let timeVal = null;
            if (typeof rawData === 'number') {
                timeVal = rawData;
            } else if (rawData && typeof rawData === 'object') {
                timeVal = rawData.currentTime ?? rawData.time ?? rawData.seconds ?? null;
            } else if (typeof payload.currentTime === 'number') {
                timeVal = payload.currentTime;
            }

            if (typeof timeVal === 'number' && !isNaN(timeVal) && timeVal >= 0) {
                this.hostCurrentTime = timeVal;
                const badge = document.getElementById('partyHostTimeBadge');
                if (badge) badge.textContent = this.formatClock(timeVal);
            }

            if (!this.isHost()) return;

            if (evName === 'pause' || evName === 'play' || evName === 'seeked') {
                clearTimeout(this.playbackDebounceTimer);
                this.playbackDebounceTimer = setTimeout(() => {
                    const nextStatus = evName === 'pause' ? 'paused' : 'playing';
                    const isSeek = evName === 'seeked';
                    this.sendHostPlayback(nextStatus, this.hostCurrentTime, true, isSeek, false);
                }, 350);
            } else if (evName === 'timeupdate' && this.hostCurrentTime > 0) {
                const now = Date.now();
                if (now - this.lastPlaybackHeartbeatAt >= 12000) {
                    this.lastPlaybackHeartbeatAt = now;
                    Api.post('party_playback', {
                        code: this.room.code,
                        userId: this.userId,
                        status: (this.room.playback && this.room.playback.status) || 'playing',
                        currentTime: this.hostCurrentTime,
                        bumpSeq: false
                    });
                }
            }
        });
    },

    async sendHostPlayback(status, currentTime = 0, bumpSeq = true, manualSync = false, fromButton = false) {
        if (!this.room || !this.isHost()) return;

        const srv = this.room.server || 'vidlink';
        if (srv === 'trailer') {
            if (status === 'paused') {
                this.sendYouTubeCommand('pauseVideo');
            } else {
                this.sendYouTubeCommand('playVideo');
            }
        } else if (fromButton && window.App) {
            if (status === 'paused') {
                App.showToast(`Stream paused for all friends at ${this.formatClock(currentTime)}.`, 'info');
            } else {
                App.showToast(`Playing & synced all friends at ${this.formatClock(currentTime)}.`, 'success');
            }
        }

        const res = await Api.post('party_playback', {
            code: this.room.code,
            userId: this.ensureUserId(),
            name: this.userName || 'Host',
            status,
            currentTime,
            bumpSeq,
            manualSync,
            m: this.room.media ? this.room.media.id : '',
            t: this.room.media ? this.room.media.type : 'movie',
            hostClaim: this.didICreateRoom(this.room.code) ? 1 : 0
        });

        if (res && res.success && res.data) {
            this.room.playback = res.data.playback;
            this.applyPlaybackState(this.room, false);
        }
    },

    applyPlaybackState(room, forceResync = false) {
        if (!room) return;
        const pb = room.playback || { status: 'playing', currentTime: 0, updatedAt: Math.floor(Date.now() / 1000), seq: 1 };
        const isHost = this.isHost();
        const hostTools = document.getElementById('partyHostPlaybackTools');
        const guestTools = document.getElementById('partyGuestPlaybackTools');
        const hostBtn = document.getElementById('partyHostPlayPauseBtn');
        const hostTimeBadge = document.getElementById('partyHostTimeBadge');
        const guestBadge = document.getElementById('partyGuestPlaybackBadge');
        const pausedOverlay = document.getElementById('partyScreenPausedOverlay');
        const pausedTitle = document.getElementById('partyPausedOverlayTitle');
        const pausedSub = document.getElementById('partyPausedOverlaySub');
        const frame = document.getElementById('partyMoviePlayerFrame');

        if (hostTools) hostTools.style.display = isHost ? 'inline-flex' : 'none';
        if (guestTools) guestTools.style.display = isHost ? 'none' : 'inline-flex';

        if (isHost) {
            if (pausedOverlay) pausedOverlay.style.display = 'none';
            if (hostBtn) {
                if (pb.status === 'paused') {
                    hostBtn.innerHTML = '<i class="fa-solid fa-play"></i> <span>Play for All</span>';
                } else {
                    hostBtn.innerHTML = '<i class="fa-solid fa-pause"></i> <span>Pause for All</span>';
                }
            }
            if (hostTimeBadge) {
                hostTimeBadge.textContent = this.formatClock(this.hostCurrentTime || pb.currentTime || 0);
            }
            if (forceResync) {
                this.updateCinemaPlayer(false, pb.currentTime || 0);
            }
            return;
        }

        // Guest / Joiner Synchronization
        const srv = room.server || 'vidlink';
        const hostName = this.escapeHtml(room.hostName || 'Host');
        const elapsedSinceUpdate = Math.min(8, Math.max(0, Math.floor(Date.now() / 1000 - (pb.updatedAt || Date.now() / 1000))));
        const targetTime = Math.max(0, Math.floor((pb.currentTime || 0) + (pb.status === 'playing' ? elapsedSinceUpdate : 0)));

        if (guestBadge) {
            if (pb.status === 'paused') {
                guestBadge.classList.add('is-paused');
                guestBadge.innerHTML = `<i class="fa-solid fa-pause"></i> <span>Paused by ${hostName} (${this.formatClock(pb.currentTime)})</span>`;
            } else {
                guestBadge.classList.remove('is-paused');
                guestBadge.innerHTML = `<i class="fa-solid fa-play"></i> <span>Synced with ${hostName}</span>`;
            }
        }

        if (pb.status === 'paused') {
            if (pausedOverlay) pausedOverlay.style.display = 'flex';
            if (pausedTitle) pausedTitle.textContent = `Paused by ${room.hostName || 'Host'}`;
            if (pausedSub) pausedSub.textContent = `Paused at ${this.formatClock(pb.currentTime || 0)} — waiting for host to resume...`;

            if (srv === 'trailer') {
                this.sendYouTubeCommand('pauseVideo');
            } else if (frame && frame.src) {
                // Stop audio/video cleanly while paused by host
                frame.src = '';
                this.activePlayerSignature = '';
            }
            this.lastPlaybackSeq = pb.seq || this.lastPlaybackSeq;
            return;
        }

        // Status === 'playing'
        if (pausedOverlay) pausedOverlay.style.display = 'none';

        const seqChanged = (pb.seq || 1) !== this.lastPlaybackSeq;
        const needsLoad = !frame || !frame.src || frame.src === window.location.href || this.activePlayerSignature === '';

        if (forceResync || seqChanged || needsLoad) {
            this.lastPlaybackSeq = pb.seq || 1;
            if (srv === 'trailer' && !needsLoad && !forceResync) {
                this.sendYouTubeCommand('seekTo', [targetTime, true]);
                this.sendYouTubeCommand('playVideo');
            } else {
                this.updateCinemaPlayer(true, targetTime);
            }
        }
    },

    async sendChatOrReaction(text, type = 'chat') {
        if (!this.room) {
            if (window.App) App.showToast('Join or create a room first.', 'info');
            return;
        }
        const uid = this.ensureUserId();
        const senderName = this.userName || 'Guest';

        const res = await Api.post('party_chat', {
            code: this.room.code,
            userId: uid,
            name: senderName,
            text,
            type,
            m: this.room.media ? this.room.media.id : '',
            t: this.room.media ? this.room.media.type : 'movie',
            hostClaim: this.didICreateRoom(this.room.code) ? 1 : 0
        });

        if (!res || !res.success || !res.data) {
            if (window.App) App.showToast((res && res.error) || 'Failed to send message. Please try again.', 'info');
            return;
        }
        this.applyRoomUpdate(res.data);
    },

    renderChatMessages() {
        const box = document.getElementById('partyChatMessages');
        if (!box || !this.room) return;

        const wasNearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
        const msgs = this.room.messages || [];

        box.innerHTML = msgs.map(m => {
            if (m.type === 'system') {
                return `<div class="chat-msg system"><span>${this.escapeHtml(m.text)}</span></div>`;
            }
            if (m.type === 'reaction') {
                return `<div class="chat-msg reaction"><strong>${this.escapeHtml(m.name)}</strong> reacted ${this.escapeHtml(m.text)}</div>`;
            }
            const isMe = m.userId === this.userId;
            return `
                <div class="chat-msg ${isMe ? 'mine' : ''}">
                    <span class="chat-sender">${this.escapeHtml(m.name)}${isMe ? ' (You)' : ''}</span>
                    <div class="chat-bubble">${this.escapeHtml(m.text)}</div>
                </div>
            `;
        }).join('');

        if (wasNearBottom || msgs.length <= 5) {
            box.scrollTop = box.scrollHeight;
        }
    },

    spawnFloatingReaction(emoji, senderName) {
        const layer = document.getElementById('partyReactionLayer');
        if (!layer) return;
        const el = document.createElement('div');
        el.className = 'floating-party-reaction';
        el.style.left = `${15 + Math.random() * 70}%`;
        el.innerHTML = `<span class="react-emoji">${this.escapeHtml(emoji)}</span><span class="react-name">${this.escapeHtml(senderName)}</span>`;
        layer.appendChild(el);
        setTimeout(() => el.remove(), 2600);
    },

    preconnectStreamHost() {
        if (this._streamPreconnected) return;
        this._streamPreconnected = true;
        ['https://vidlink.pro', 'https://vidfast.vc'].forEach(origin => {
            const link = document.createElement('link');
            link.rel = 'preconnect';
            link.href = origin;
            link.crossOrigin = 'anonymous';
            document.head.appendChild(link);
        });
    },

    startPolling() {
        this.stopPolling();
        const isCompact = window.Api && Api.isTabletOrMobile();
        const intervalMs = isCompact ? 3200 : 2400;
        this.pollTimer = setInterval(() => {
            if (document.hidden || !this.room || this.currentStage === 'setup') return;
            this.pollRoomState();
        }, intervalMs);
    },

    stopPolling() {
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
    },

    async pollRoomState() {
        if (!this.room) return;
        const data = await Api.request('party_get', {
            code: this.room.code,
            userId: this.ensureUserId(),
            name: this.userName || 'Guest',
            m: this.room.media ? this.room.media.id : '',
            t: this.room.media ? this.room.media.type : 'movie',
            hostClaim: this.didICreateRoom(this.room.code) ? 1 : 0
        });
        if (data) {
            this.applyRoomUpdate(data);
        }
    },

    applyRoomUpdate(updatedRoom) {
        const prevServer = this.room ? this.room.server : null;
        this.room = updatedRoom;
        this.room.seats = this.normalizeSeatsMap(updatedRoom.seats);

        // Trigger floating reactions for newly arrived reaction messages
        (this.room.messages || []).forEach(msg => {
            if (!this.seenReactionIds.has(msg.id)) {
                this.seenReactionIds.add(msg.id);
                if (msg.type === 'reaction' && this.currentStage === 'cinema') {
                    this.spawnFloatingReaction(msg.text, msg.name);
                }
            }
        });

        // Skip redundant DOM & 3D updates if seats, messages, server, and playback have not changed
        const seatsKeys = Object.entries(this.room.seats).map(([k, v]) => `${k}:${v.userId}`).sort().join(',');
        const msgs = this.room.messages || [];
        const lastMsgId = msgs.length ? msgs[msgs.length - 1].id : '';
        const pb = this.room.playback || { status: 'playing', seq: 1 };
        const sig = `${this.currentStage}|${this.room.server}|${pb.status}:${pb.seq}|${seatsKeys}|${msgs.length}|${lastMsgId}`;
        if (this.lastRenderSignature === sig) return;
        this.lastRenderSignature = sig;

        if (this.currentStage === 'seats') {
            this.renderSeatMap();
            if (this.pendingSeatId) {
                this.previewSeat(this.pendingSeatId);
            }
        } else if (this.currentStage === 'cinema') {
            this.renderForegroundRows();
            this.renderAudienceStrip();
            this.renderChatMessages();
            if (prevServer !== this.room.server) {
                this.syncServerPills();
                this.updateCinemaPlayer(true, pb.currentTime || 0);
            }
            this.applyPlaybackState(this.room, false);
        }
    },

    copyInviteLink() {
        if (!this.room) return;
        const base = window.location.href.split('#')[0];
        const link = `${base}#party?room=${encodeURIComponent(this.room.code)}&m=${encodeURIComponent(this.room.media.id)}&t=${encodeURIComponent(this.room.media.type)}`;
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(link).then(() => {
                if (window.App) App.showToast(`Invite link copied! Share with friends (Code: ${this.room.code})`, 'success');
            });
        } else {
            window.prompt('Copy Watch Party invite link:', link);
        }
    },

    escapeHtml(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }
};

window.WatchParty = WatchParty;
