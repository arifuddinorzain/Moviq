<?php
/**
 * Moviq - REST API Gateway
 * Handles all AJAX queries from the frontend, caches results, and returns clean JSON.
 */

header('Content-Type: application/json; charset=utf-8');
header('Access-Control-Allow-Origin: *');
header('Access-Control-Allow-Methods: GET, POST, OPTIONS');
header('Access-Control-Allow-Headers: Content-Type');

if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') {
    http_response_code(200);
    exit;
}

require_once __DIR__ . '/config.php';

/**
 * Watch Party Storage Helpers
 */
function party_rooms_dir() {
    $dir = CACHE_DIR . '/party_rooms';
    if (!is_dir($dir)) {
        @mkdir($dir, 0755, true);
    }
    return $dir;
}

function party_clean_code($code) {
    return preg_replace('/[^A-Z0-9]/', '', strtoupper(trim((string)$code)));
}

function party_get_input() {
    $raw = @file_get_contents('php://input');
    $json = $raw ? json_decode($raw, true) : null;
    if (!is_array($json)) {
        $json = [];
    }
    return array_merge($_GET, $_POST, $json);
}

function party_generate_code($length = 6) {
    $chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    $code = '';
    for ($i = 0; $i < $length; $i++) {
        $code .= $chars[random_int(0, strlen($chars) - 1)];
    }
    return $code;
}

function party_load_room($code) {
    $clean = party_clean_code($code);
    if (strlen($clean) < 4) return null;
    $file = party_rooms_dir() . '/' . $clean . '.json';
    if (!file_exists($file)) return null;

    $raw = @file_get_contents($file);
    $room = $raw ? json_decode($raw, true) : null;
    if (!is_array($room)) return null;

    // Expire room after 12 hours of inactivity
    if (time() - ($room['updatedAt'] ?? $room['createdAt'] ?? 0) > 43200) {
        @unlink($file);
        return null;
    }

    // Prune inactive seated users (> 30 min without heartbeat)
    if (!empty($room['seats']) && is_array($room['seats'])) {
        $cutoff = time() - 1800;
        $changed = false;
        foreach ($room['seats'] as $seatId => $seatInfo) {
            if (($seatInfo['lastSeen'] ?? 0) < $cutoff) {
                unset($room['seats'][$seatId]);
                $changed = true;
            }
        }
        if ($changed) {
            party_save_room($room);
        }
    }

    return $room;
}

function party_save_room($room) {
    if (empty($room['code'])) return false;
    $clean = party_clean_code($room['code']);
    $room['updatedAt'] = time();
    $file = party_rooms_dir() . '/' . $clean . '.json';
    return @file_put_contents($file, json_encode($room, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)) !== false;
}

function party_rehydrate_room($code, $in) {
    $mId = (int)($in['m'] ?? ($in['mediaId'] ?? 0));
    if ($code === '' || $mId <= 0) return null;
    $mType = (($in['t'] ?? ($in['mediaType'] ?? 'movie')) === 'tv') ? 'tv' : 'movie';
    $tmdb = tmdb_request("/{$mType}/{$mId}", ['append_to_response' => 'videos'], 3600);
    if (!$tmdb) return null;

    $trailerKey = null;
    if (!empty($tmdb['videos']['results'])) {
        foreach ($tmdb['videos']['results'] as $v) {
            if ($v['site'] === 'YouTube' && in_array($v['type'], ['Trailer', 'Teaser', 'Clip'])) {
                $trailerKey = $v['key'];
                if ($v['type'] === 'Trailer') break;
            }
        }
    }

    $userId = preg_replace('/[^a-zA-Z0-9_-]/', '', (string)($in['userId'] ?? ''));
    $isHostClaim = !empty($in['hostClaim']) && $userId !== '';
    $hostName = mb_substr(trim((string)($in['name'] ?? ($in['hostName'] ?? 'Host'))), 0, 24) ?: 'Host';
    $mTitle = $tmdb['title'] ?? $tmdb['name'] ?? 'Movie Night';

    $room = [
        'code' => $code,
        'roomName' => $mTitle . ' Watch Party',
        'hostId' => $isHostClaim ? $userId : 'shared',
        'hostName' => $isHostClaim ? $hostName : 'Friend',
        'createdAt' => time(),
        'updatedAt' => time(),
        'server' => 'vidlink',
        'season' => 1,
        'episode' => 1,
        'playback' => [
            'status' => 'playing',
            'currentTime' => 0,
            'updatedAt' => time(),
            'seq' => 1
        ],
        'media' => [
            'id' => $mId,
            'type' => $mType,
            'title' => $mTitle,
            'poster_path' => $tmdb['poster_path'] ?? '',
            'backdrop_path' => $tmdb['backdrop_path'] ?? '',
            'release_date' => $tmdb['release_date'] ?? ($tmdb['first_air_date'] ?? ''),
            'vote_average' => $tmdb['vote_average'] ?? 0,
            'overview' => $tmdb['overview'] ?? '',
            'trailer_key' => $trailerKey
        ],
        'seats' => [],
        'messages' => [
            [
                'id' => uniqid('msg_', true),
                'userId' => 'system',
                'name' => 'Moviq Cinema',
                'text' => "🎬 Joined Watch Party room {$code} for \"{$mTitle}\". Pick your seat!",
                'type' => 'system',
                'ts' => time()
            ]
        ]
    ];
    party_save_room($room);
    return $room;
}

function party_reclaim_if_creator(&$room, $in) {
    if (!$room) return;
    $userId = preg_replace('/[^a-zA-Z0-9_-]/', '', (string)($in['userId'] ?? ''));
    if (($room['hostId'] ?? '') === 'shared' && !empty($in['hostClaim']) && $userId !== '') {
        $room['hostId'] = $userId;
        $claimName = mb_substr(trim((string)($in['name'] ?? '')), 0, 24);
        if ($claimName !== '') {
            $room['hostName'] = $claimName;
        }
        party_save_room($room);
    }
}

$action = isset($_GET['action']) ? trim($_GET['action']) : '';
$page = isset($_GET['page']) ? max(1, (int)$_GET['page']) : 1;
$id = isset($_GET['id']) ? (int)$_GET['id'] : 0;
$type = isset($_GET['type']) ? trim($_GET['type']) : 'movie';
if (!in_array($type, ['movie', 'tv', 'all', 'person'])) {
    $type = 'movie';
}

$response = [
    'success' => false,
    'data' => null,
    'error' => null
];

try {
    switch ($action) {
        case 'trending':
            $mediaType = in_array($type, ['all', 'movie', 'tv']) ? $type : 'all';
            $timeWindow = (isset($_GET['time']) && $_GET['time'] === 'week') ? 'week' : 'day';
            $data = tmdb_request("/trending/{$mediaType}/{$timeWindow}", ['page' => $page]);
            if ($data) {
                $response['success'] = true;
                $response['data'] = $data;
            } else {
                $response['error'] = 'Failed to fetch trending titles.';
            }
            break;

        case 'hero_slides':
            // Fetch top trending movies with rich backdrops and details for the hero banner
            $trending = tmdb_request('/trending/movie/day', ['page' => 1]);
            $slides = [];
            if ($trending && !empty($trending['results'])) {
                // Filter items with backdrops, take top 6
                $count = 0;
                foreach ($trending['results'] as $item) {
                    if (!empty($item['backdrop_path']) && $count < 6) {
                        // Fetch videos for trailer key
                        $videos = tmdb_request("/movie/{$item['id']}/videos", [], 3600);
                        $trailerKey = null;
                        if ($videos && !empty($videos['results'])) {
                            foreach ($videos['results'] as $v) {
                                if ($v['site'] === 'YouTube' && ($v['type'] === 'Trailer' || $v['type'] === 'Teaser')) {
                                    $trailerKey = $v['key'];
                                    if ($v['type'] === 'Trailer' && (stripos($v['name'], 'Official') !== false || stripos($v['name'], 'Main') !== false)) {
                                        break;
                                    }
                                }
                            }
                        }
                        
                        $item['trailer_key'] = $trailerKey;
                        $item['backdrop_url'] = tmdb_image($item['backdrop_path'], 'w1280');
                        $item['backdrop_mobile_url'] = tmdb_image($item['backdrop_path'], 'w780');
                        $item['poster_url'] = tmdb_image($item['poster_path'], 'w342');
                        $slides[] = $item;
                        $count++;
                    }
                }
                $response['success'] = true;
                $response['data'] = $slides;
            } else {
                $response['error'] = 'Hero slides unavailable.';
            }
            break;

        case 'popular_movies':
            $data = tmdb_request('/movie/popular', ['page' => $page]);
            if ($data) {
                $response['success'] = true;
                $response['data'] = $data;
            }
            break;

        case 'top_rated_movies':
            $data = tmdb_request('/movie/top_rated', ['page' => $page]);
            if ($data) {
                $response['success'] = true;
                $response['data'] = $data;
            }
            break;

        case 'now_playing':
            $data = tmdb_request('/movie/now_playing', ['page' => $page]);
            if ($data) {
                $response['success'] = true;
                $response['data'] = $data;
            }
            break;

        case 'upcoming_movies':
            $data = tmdb_request('/movie/upcoming', ['page' => $page]);
            if ($data) {
                $response['success'] = true;
                $response['data'] = $data;
            }
            break;

        case 'korean_movies':
            $data = tmdb_request('/discover/movie', [
                'page' => $page,
                'with_original_language' => 'ko',
                'sort_by' => 'popularity.desc',
                'include_adult' => 'false',
                'vote_count.gte' => 20
            ], 3600);
            if ($data) {
                $response['success'] = true;
                $response['data'] = $data;
            }
            break;

        case 'popular_tv':
            $data = tmdb_request('/tv/popular', ['page' => $page]);
            if ($data) {
                $response['success'] = true;
                $response['data'] = $data;
            }
            break;

        case 'top_rated_tv':
            $data = tmdb_request('/tv/top_rated', ['page' => $page]);
            if ($data) {
                $response['success'] = true;
                $response['data'] = $data;
            }
            break;

        case 'on_the_air_tv':
            $data = tmdb_request('/tv/on_the_air', ['page' => $page]);
            if ($data) {
                $response['success'] = true;
                $response['data'] = $data;
            }
            break;

        case 'genres':
            $movieGenres = tmdb_request('/genre/movie/list', [], 86400);
            $tvGenres = tmdb_request('/genre/tv/list', [], 86400);
            $response['success'] = true;
            $response['data'] = [
                'movie' => $movieGenres['genres'] ?? [],
                'tv' => $tvGenres['genres'] ?? []
            ];
            break;

        case 'discover':
            $media = ($type === 'tv') ? 'tv' : 'movie';
            $params = [
                'page' => $page,
                'include_adult' => 'false',
                'include_video' => 'false'
            ];

            if (!empty($_GET['with_genres'])) {
                $params['with_genres'] = trim($_GET['with_genres']);
            }
            if (!empty($_GET['with_original_language'])) {
                $params['with_original_language'] = trim($_GET['with_original_language']);
            }
            if (!empty($_GET['sort_by'])) {
                $params['sort_by'] = trim($_GET['sort_by']);
            } else {
                $params['sort_by'] = 'popularity.desc';
            }
            if (!empty($_GET['year'])) {
                if ($media === 'tv') {
                    $params['first_air_date_year'] = (int)$_GET['year'];
                } else {
                    $params['primary_release_year'] = (int)$_GET['year'];
                }
            }
            if (!empty($_GET['min_rating'])) {
                $params['vote_average.gte'] = (float)$_GET['min_rating'];
                $params['vote_count.gte'] = 50; // Filter out 1-vote anomalies
            }

            $data = tmdb_request("/discover/{$media}", $params);
            if ($data) {
                $response['success'] = true;
                $response['data'] = $data;
            }
            break;

        case 'search':
            $query = isset($_GET['query']) ? trim($_GET['query']) : '';
            if (empty($query)) {
                $response['error'] = 'Search query is required.';
                break;
            }
            $searchType = isset($_GET['search_type']) ? trim($_GET['search_type']) : 'multi';
            if (!in_array($searchType, ['multi', 'movie', 'tv', 'person'])) {
                $searchType = 'multi';
            }

            $data = tmdb_request("/search/{$searchType}", [
                'query' => $query,
                'page' => $page,
                'include_adult' => 'false'
            ], 600); // 10 min search cache
            
            if ($data) {
                $response['success'] = true;
                $response['data'] = $data;
            }
            break;

        case 'details':
            if ($id <= 0) {
                $response['error'] = 'Valid ID is required.';
                break;
            }
            $media = ($type === 'tv') ? 'tv' : 'movie';
            $data = tmdb_request("/{$media}/{$id}", [
                'append_to_response' => 'videos,credits,similar,recommendations,images,keywords,reviews,external_ids'
            ], 3600);

            if ($data) {
                // Find trailer
                $trailerKey = null;
                if (!empty($data['videos']['results'])) {
                    foreach ($data['videos']['results'] as $v) {
                        if ($v['site'] === 'YouTube' && in_array($v['type'], ['Trailer', 'Teaser', 'Clip'])) {
                            $trailerKey = $v['key'];
                            if ($v['type'] === 'Trailer') {
                                break;
                            }
                        }
                    }
                }
                $data['trailer_key'] = $trailerKey;
                $data['media_type'] = $media;
                $response['success'] = true;
                $response['data'] = $data;
            } else {
                $response['error'] = 'Title details not found.';
            }
            break;

        case 'person':
            if ($id <= 0) {
                $response['error'] = 'Valid Person ID is required.';
                break;
            }
            $data = tmdb_request("/person/{$id}", [
                'append_to_response' => 'combined_credits,images'
            ], 86400);

            if ($data) {
                $response['success'] = true;
                $response['data'] = $data;
            }
            break;

        case 'tv_season':
            $seasonNumber = isset($_GET['season']) ? (int)$_GET['season'] : 1;
            if ($id <= 0) {
                $response['error'] = 'Valid TV ID is required.';
                break;
            }
            $data = tmdb_request("/tv/{$id}/season/{$seasonNumber}", [], 86400);
            if ($data) {
                $response['success'] = true;
                $response['data'] = $data;
            } else {
                $response['error'] = 'Season data not found.';
            }
            break;

        case 'stream_proxy':
            require_once __DIR__ . '/includes/stream_proxy.php';
            $targetUrl = isset($_GET['url']) ? trim($_GET['url']) : '';
            proxy_hls_stream($targetUrl);
            exit;

        case 'livetv_channels':
            require_once __DIR__ . '/includes/iptv.php';
            $category = isset($_GET['category']) ? trim($_GET['category']) : 'all';
            $search = isset($_GET['search']) ? trim($_GET['search']) : '';
            $channels = get_iptv_channels($category, $search);
            foreach ($channels as &$ch) {
                if (!isset($ch['description']) && isset($ch['current_show'])) {
                    $ch['description'] = $ch['current_show'];
                }
            }
            unset($ch);
            $response['success'] = true;
            $response['data'] = $channels;
            break;

        case 'party_create':
            $in = party_get_input();
            $hostName = trim((string)($in['hostName'] ?? 'Host'));
            if ($hostName === '') $hostName = 'Host';
            $hostName = mb_substr($hostName, 0, 24);
            $hostId = preg_replace('/[^a-zA-Z0-9_-]/', '', (string)($in['userId'] ?? ''));
            if ($hostId === '') {
                $hostId = 'host_' . bin2hex(random_bytes(4));
            }
            $mediaId = (int)($in['mediaId'] ?? 0);
            $mediaType = (($in['mediaType'] ?? 'movie') === 'tv') ? 'tv' : 'movie';

            if ($mediaId <= 0) {
                $response['error'] = 'Please select a movie or TV show first.';
                break;
            }

            // Fetch canonical metadata + trailer from TMDB
            $tmdb = tmdb_request("/{$mediaType}/{$mediaId}", ['append_to_response' => 'videos'], 3600);
            $title = trim((string)($in['title'] ?? ($tmdb['title'] ?? $tmdb['name'] ?? 'Movie Night')));
            $trailerKey = null;
            if (!empty($tmdb['videos']['results'])) {
                foreach ($tmdb['videos']['results'] as $v) {
                    if ($v['site'] === 'YouTube' && in_array($v['type'], ['Trailer', 'Teaser', 'Clip'])) {
                        $trailerKey = $v['key'];
                        if ($v['type'] === 'Trailer') break;
                    }
                }
            }

            $code = party_generate_code(6);
            while (file_exists(party_rooms_dir() . '/' . $code . '.json')) {
                $code = party_generate_code(6);
            }

            $roomName = trim((string)($in['roomName'] ?? ''));
            if ($roomName === '') {
                $roomName = $title . ' Watch Party';
            }

            $room = [
                'code' => $code,
                'roomName' => mb_substr($roomName, 0, 60),
                'hostId' => $hostId,
                'hostName' => $hostName,
                'createdAt' => time(),
                'updatedAt' => time(),
                'server' => 'vidlink',
                'season' => max(1, (int)($in['season'] ?? 1)),
                'episode' => max(1, (int)($in['episode'] ?? 1)),
                'playback' => [
                    'status' => 'playing',
                    'currentTime' => 0,
                    'updatedAt' => time(),
                    'seq' => 1
                ],
                'media' => [
                    'id' => $mediaId,
                    'type' => $mediaType,
                    'title' => $title,
                    'poster_path' => $tmdb['poster_path'] ?? ($in['posterPath'] ?? ''),
                    'backdrop_path' => $tmdb['backdrop_path'] ?? ($in['backdropPath'] ?? ''),
                    'release_date' => $tmdb['release_date'] ?? ($tmdb['first_air_date'] ?? ''),
                    'vote_average' => $tmdb['vote_average'] ?? 0,
                    'overview' => $tmdb['overview'] ?? '',
                    'trailer_key' => $trailerKey
                ],
                'seats' => new stdClass(),
                'messages' => [
                    [
                        'id' => uniqid('msg_', true),
                        'userId' => 'system',
                        'name' => 'Moviq Cinema',
                        'text' => "🍿 {$hostName} created room {$code} for \"{$title}\". Pick a seat!",
                        'type' => 'system',
                        'ts' => time()
                    ]
                ]
            ];

            // Convert empty stdClass after saving/reloading uniformly as array
            $room['seats'] = [];
            party_save_room($room);
            $response['success'] = true;
            $response['data'] = $room;
            break;

        case 'party_get':
            $in = party_get_input();
            $code = party_clean_code($in['code'] ?? '');
            $room = party_load_room($code);

            // Auto-rehydrate shared link room if serverless instance has empty /tmp
            if (!$room && $code !== '' && !empty($in['m'])) {
                $room = party_rehydrate_room($code, $in);
            }
            party_reclaim_if_creator($room, $in);

            if ($room) {
                if (!empty($in['userId']) && !empty($room['seats'])) {
                    $now = time();
                    foreach ($room['seats'] as $sId => $sInfo) {
                        if (($sInfo['userId'] ?? '') === $in['userId']) {
                            // Throttle disk writes on polling heartbeats to once every 30s
                            if ($now - ($sInfo['lastSeen'] ?? 0) >= 30) {
                                $room['seats'][$sId]['lastSeen'] = $now;
                                party_save_room($room);
                            }
                            break;
                        }
                    }
                }
                $response['success'] = true;
                $response['data'] = $room;
            } else {
                $response['error'] = 'Watch Party room not found or expired.';
            }
            break;

        case 'party_seat':
            $in = party_get_input();
            $code = party_clean_code($in['code'] ?? '');
            $seatId = strtoupper(trim((string)($in['seatId'] ?? '')));
            $userId = preg_replace('/[^a-zA-Z0-9_-]/', '', (string)($in['userId'] ?? ''));
            $name = mb_substr(trim((string)($in['name'] ?? 'Guest')), 0, 24) ?: 'Guest';
            $avatarColor = preg_replace('/[^#a-fA-F0-9]/', '', (string)($in['avatarColor'] ?? '#ff0080')) ?: '#ff0080';

            $room = party_load_room($code);
            if (!$room && $code !== '' && !empty($in['m'])) {
                $room = party_rehydrate_room($code, $in);
            }
            party_reclaim_if_creator($room, $in);
            if (!$room) {
                $response['error'] = 'Watch Party room not found.';
                break;
            }
            if (!preg_match('/^[A-F](?:[1-9]|10)$/', $seatId) || $userId === '') {
                $response['error'] = 'Invalid seat or user.';
                break;
            }

            if (!isset($room['seats']) || !is_array($room['seats'])) {
                $room['seats'] = [];
            }

            if (isset($room['seats'][$seatId]) && ($room['seats'][$seatId]['userId'] ?? '') !== $userId) {
                $takenBy = $room['seats'][$seatId]['name'] ?? 'another friend';
                $response['error'] = "Seat {$seatId} is already taken by {$takenBy}. Please pick another seat!";
                break;
            }

            $prevSeat = null;
            foreach ($room['seats'] as $existingSeat => $info) {
                if (($info['userId'] ?? '') === $userId) {
                    $prevSeat = $existingSeat;
                    unset($room['seats'][$existingSeat]);
                }
            }

            $rowLetter = substr($seatId, 0, 1);
            $colNum = (int)substr($seatId, 1);
            $room['seats'][$seatId] = [
                'seatId' => $seatId,
                'row' => $rowLetter,
                'col' => $colNum,
                'userId' => $userId,
                'name' => $name,
                'avatarColor' => $avatarColor,
                'joinedAt' => time(),
                'lastSeen' => time()
            ];

            if ($prevSeat !== $seatId) {
                $room['messages'][] = [
                    'id' => uniqid('msg_', true),
                    'userId' => 'system',
                    'name' => 'Moviq Cinema',
                    'text' => $prevSeat
                        ? "💺 {$name} moved from seat {$prevSeat} to {$seatId}."
                        : "💺 {$name} took seat {$seatId}.",
                    'type' => 'system',
                    'ts' => time()
                ];
                $room['messages'] = array_slice($room['messages'], -60);
            }

            party_save_room($room);
            $response['success'] = true;
            $response['data'] = $room;
            break;

        case 'party_leave_seat':
            $in = party_get_input();
            $code = party_clean_code($in['code'] ?? '');
            $userId = preg_replace('/[^a-zA-Z0-9_-]/', '', (string)($in['userId'] ?? ''));
            $room = party_load_room($code);
            if ($room && !empty($room['seats']) && $userId !== '') {
                foreach ($room['seats'] as $sId => $sInfo) {
                    if (($sInfo['userId'] ?? '') === $userId) {
                        unset($room['seats'][$sId]);
                    }
                }
                party_save_room($room);
            }
            $response['success'] = true;
            $response['data'] = $room;
            break;

        case 'party_chat':
            $in = party_get_input();
            $code = party_clean_code($in['code'] ?? '');
            $userId = preg_replace('/[^a-zA-Z0-9_-]/', '', (string)($in['userId'] ?? ''));
            $name = mb_substr(trim((string)($in['name'] ?? 'Guest')), 0, 24) ?: 'Guest';
            $text = mb_substr(trim((string)($in['text'] ?? '')), 0, 240);
            $msgType = (($in['type'] ?? 'chat') === 'reaction') ? 'reaction' : 'chat';

            $room = party_load_room($code);
            if (!$room && $code !== '' && !empty($in['m'])) {
                $room = party_rehydrate_room($code, $in);
            }
            party_reclaim_if_creator($room, $in);
            if (!$room) {
                $response['error'] = 'Watch Party room not found.';
                break;
            }
            if ($text === '') {
                $response['error'] = 'Message cannot be empty.';
                break;
            }

            $room['messages'][] = [
                'id' => uniqid('msg_', true),
                'userId' => $userId ?: 'guest',
                'name' => $name,
                'text' => $text,
                'type' => $msgType,
                'ts' => time()
            ];
            $room['messages'] = array_slice($room['messages'], -60);
            party_save_room($room);
            $response['success'] = true;
            $response['data'] = $room;
            break;

        case 'party_update_server':
            $in = party_get_input();
            $code = party_clean_code($in['code'] ?? '');
            $userId = preg_replace('/[^a-zA-Z0-9_-]/', '', (string)($in['userId'] ?? ''));
            $server = trim((string)($in['server'] ?? 'vidlink'));
            if (!in_array($server, ['vidlink', 'vidfast', 'embedsu', 'vidsrc', 'trailer'])) {
                $server = 'vidlink';
            }
            $room = party_load_room($code);
            if (!$room && $code !== '' && !empty($in['m'])) {
                $room = party_rehydrate_room($code, $in);
            }
            party_reclaim_if_creator($room, $in);
            if (!$room) {
                $response['error'] = 'Room not found.';
                break;
            }
            if ($userId === '' || ($room['hostId'] ?? '') !== $userId) {
                $response['error'] = 'Only the room creator can change the stream server.';
                break;
            }
            if (($room['server'] ?? 'vidlink') !== $server) {
                $room['server'] = $server;
                $hostLabel = $room['hostName'] ?? 'Host';
                $room['messages'][] = [
                    'id' => uniqid('msg_', true),
                    'userId' => 'system',
                    'name' => 'Moviq Cinema',
                    'text' => "📡 {$hostLabel} switched stream source to " . strtoupper($server) . ".",
                    'type' => 'system',
                    'ts' => time()
                ];
                $room['messages'] = array_slice($room['messages'], -60);
                party_save_room($room);
            }
            $response['success'] = true;
            $response['data'] = $room;
            break;

        case 'party_playback':
            $in = party_get_input();
            $code = party_clean_code($in['code'] ?? '');
            $userId = preg_replace('/[^a-zA-Z0-9_-]/', '', (string)($in['userId'] ?? ''));
            $status = (($in['status'] ?? 'playing') === 'paused') ? 'paused' : 'playing';
            $currentTime = max(0, round((float)($in['currentTime'] ?? 0), 1));
            $bumpSeq = !empty($in['bumpSeq']);
            $isManualSync = !empty($in['manualSync']);

            $room = party_load_room($code);
            if (!$room && $code !== '' && !empty($in['m'])) {
                $room = party_rehydrate_room($code, $in);
            }
            party_reclaim_if_creator($room, $in);
            if (!$room) {
                $response['error'] = 'Room not found.';
                break;
            }
            if ($userId === '' || ($room['hostId'] ?? '') !== $userId) {
                $response['error'] = 'Only the room creator can control playback.';
                break;
            }

            $prev = $room['playback'] ?? ['status' => 'playing', 'currentTime' => 0, 'updatedAt' => time(), 'seq' => 1];
            $prevStatus = $prev['status'] ?? 'playing';
            $seq = (int)($prev['seq'] ?? 1);
            if ($bumpSeq || $prevStatus !== $status) {
                $seq++;
            }

            $room['playback'] = [
                'status' => $status,
                'currentTime' => $currentTime,
                'updatedAt' => time(),
                'seq' => $seq
            ];

            if ($prevStatus !== $status || $isManualSync) {
                $mins = floor($currentTime / 60);
                $secs = floor($currentTime) % 60;
                $timeStr = sprintf('%02d:%02d', $mins, $secs);
                $hostLabel = $room['hostName'] ?? 'Host';
                if ($isManualSync) {
                    $notice = "🔄 {$hostLabel} synced everyone to {$timeStr}.";
                } elseif ($status === 'paused') {
                    $notice = "⏸️ {$hostLabel} paused the movie at {$timeStr}.";
                } else {
                    $notice = "▶️ {$hostLabel} resumed the movie at {$timeStr}.";
                }
                $room['messages'][] = [
                    'id' => uniqid('msg_', true),
                    'userId' => 'system',
                    'name' => 'Moviq Cinema',
                    'text' => $notice,
                    'type' => 'system',
                    'ts' => time()
                ];
                $room['messages'] = array_slice($room['messages'], -60);
            }

            party_save_room($room);
            $response['success'] = true;
            $response['data'] = $room;
            break;

        default:
            $response['error'] = 'Invalid action specified.';
            break;
    }
} catch (Exception $e) {
    $response['error'] = $e->getMessage();
}

echo json_encode($response, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
