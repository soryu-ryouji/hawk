package api

import (
	"net/http"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

const (
	public         library.Capability = 0
	startupPattern                    = "GET /api/v1/app/startup"
	itemUploadPath                    = "/api/v1/item/upload"
)

// 方法、路径和能力一起注册。ServeMux 匹配后才鉴权，HEAD 与 GET 共用同一策略。
type route struct {
	pattern    string
	capability library.Capability
	handler    http.HandlerFunc
}

func (s *Server) apiRoutes() []route {
	routes := []route{
		{"GET /api/v1/app/info", library.CapRead, s.handleAppInfo},
		{startupPattern, library.CapRead, s.handleStartup},
		{"GET /api/v1/app/status", library.CapRead, s.handleStatus},
		{"GET /api/v1/app/lan", library.CapManage, s.handleLanGet},
		{"PUT /api/v1/app/lan", library.CapManage, s.handleLanPut},
		{"GET /api/v1/app/lan/peers", library.CapManage, s.handleLanPeers},
		{"GET /api/v1/app/lan/clients", library.CapManage, s.handleLanClients},
		{"POST /api/v1/app/lan/device-keys", library.CapManage, s.handleDeviceKeyCreate},
		{"GET /api/v1/app/lan/device-keys/{key_id}", library.CapManage, s.handleDeviceKeyGet},
		{"DELETE /api/v1/app/lan/device-keys/{key_id}", library.CapManage, s.handleDeviceKeyDelete},
		{"GET /api/v1/app/lan/pair-requests", library.CapManage, s.handlePairRequestList},
		{"POST /api/v1/app/lan/pair-requests/{request_id}/decision", library.CapManage, s.handlePairRequestDecision},

		{"GET /api/v1/library/info", library.CapRead, s.handleLibraryInfo},
		{"GET /api/v1/library/counts", library.CapRead, s.handleLibraryCounts},
		{"PATCH /api/v1/library/info", library.CapManage, s.handleLibraryRename},
		{"PUT /api/v1/library/scan", library.CapManage, s.handleLibraryScan},
		{"POST /api/v1/library/reindex", library.CapManage, s.handleLibraryReindex},
		{"POST /api/v1/library/rescan", library.CapManage, s.handleLibraryRescan},
		{"POST /api/v1/library/refresh_cache", library.CapManage, s.handleRefreshCache},
		{"POST /api/v1/library/cleanup_index", library.CapManage, s.handleCleanupIndex},

		{"GET /api/v1/folder/list", library.CapRead, s.handleFolderList},
		{"POST /api/v1/folder/create", library.CapImport, s.handleFolderCreate},
		{"POST /api/v1/folder/update", library.CapEdit, s.handleFolderUpdate},
		{"POST /api/v1/folder/delete", library.CapEdit, s.handleFolderDelete},
		{"POST /api/v1/folder/restore", library.CapEdit, s.handleFolderRestore},

		{"POST /api/v1/item/list", library.CapRead, s.handleItemList},
		{"POST /api/v1/item/skeleton", library.CapRead, s.handleItemSkeleton},
		{"POST /api/v1/item/duplicates", library.CapManage, s.handleItemDuplicates},
		{"POST /api/v1/item/aggregate", library.CapRead, s.handleItemAggregate},
		{"GET /api/v1/item/detail", library.CapRead, s.handleItemDetail},
		{"GET /api/v1/item/count", library.CapRead, s.handleItemCount},
		{"POST /api/v1/item/add", library.CapManage, s.handleItemAdd},
		{"POST " + itemUploadPath, library.CapImport, s.handleItemUpload},
		{"POST /api/v1/item/update", library.CapEdit, s.handleItemUpdate},
		{"POST /api/v1/item/batch_update", library.CapEdit, s.handleItemBatchUpdate},
		{"POST /api/v1/item/delete", library.CapEdit, s.handleItemDelete},
		{"POST /api/v1/item/restore", library.CapEdit, s.handleItemRestore},
		{"GET /api/v1/item/thumbnail", library.CapRead, s.handleItemThumbnail},
		{"GET /api/v1/item/file", library.CapRead, s.handleItemFile},
		{"POST /api/v1/item/playback", library.CapRead, s.handleCreatePlayback},
		{"DELETE /api/v1/item/playback/{ticket}", library.CapRead, s.handleDeletePlayback},
		{"POST /api/v1/item/refresh_thumbnail", library.CapEdit, s.handleRefreshThumbnail},
		{"POST /api/v1/item/replace", library.CapEdit, s.handleItemReplace},

		{"GET /api/v1/category/list", library.CapRead, s.handleCategoryList},
		{"POST /api/v1/category/create", library.CapEdit, s.handleCategoryCreate},
		{"POST /api/v1/category/update", library.CapEdit, s.handleCategoryUpdate},
		{"POST /api/v1/category/delete", library.CapEdit, s.handleCategoryDelete},

		{"GET /api/v1/tag/list", library.CapRead, s.handleTagList},
		{"POST /api/v1/tag/create", library.CapEdit, s.handleTagCreate},
		{"POST /api/v1/tag/update", library.CapEdit, s.handleTagUpdate},
		{"POST /api/v1/tag/delete", library.CapEdit, s.handleTagDelete},

		{"GET /api/v1/view/preferences", library.CapRead, s.handleViewPreferences},
		{"PUT /api/v1/view/preference", library.CapEdit, s.handleViewPreferencePut},
		{"DELETE /api/v1/view/preference", library.CapEdit, s.handleViewPreferenceDelete},

		{"GET /api/v1/global_filter/list", library.CapRead, s.handleGlobalFilterList},
		{"PUT /api/v1/global_filter", library.CapEdit, s.handleGlobalFilterPut},

		{"GET /api/v1/lock/list", library.CapRead, s.handleLockList},
		{"POST /api/v1/lock/set", library.CapManage, s.handleLockSet},
		{"POST /api/v1/lock/remove", library.CapManage, s.handleLockRemove},
		{"POST /api/v1/lock/unlock", library.CapRead, s.handleLockUnlock},

		{"POST /api/v1/trash/clear", library.CapEdit, s.handleTrashClear},

		{"GET /api/v1/events", library.CapRead, s.handleEvents},
	}
	// 仅在对应的监听器上开放登录与配对入口。
	switch s.Mode {
	case ModeLocal:
		routes = append(routes,
			route{"GET /api/v1/update/status", library.CapManage, s.handleUpdateStatus},
			route{"POST /api/v1/update/apply", library.CapManage, s.handleUpdateApply},
		)
	case ModeWeb:
		routes = append(routes,
			route{"POST /api/v1/app/session", public, s.handleAppSession},
			route{"DELETE /api/v1/app/session", library.CapRead, s.handleDeleteSession},
		)
	case ModePeer:
		routes = append(routes,
			route{"GET /api/v1/ai/status", library.CapRead, s.handleAIStatus},
			route{"POST /api/v1/ai/search", library.CapRead, s.handleAISearch},
			route{"GET /api/v1/app/lan/connection-info", public, s.handleLanConnectionInfo},
			route{"POST /api/v1/app/lan/pair-requests", public, s.handlePairRequestCreate},
			route{"GET /api/v1/app/lan/pair-requests/{request_id}", public, s.handlePairRequestStatus},
		)
	}
	return routes
}

// Handler 让 API 独立处理 404/405，避免未知 API 被前端的 index.html 兜底。
func (s *Server) Handler() http.Handler {
	api := http.NewServeMux()
	for _, route := range s.apiRoutes() {
		var handler http.Handler = route.handler
		if route.pattern != startupPattern {
			handler = s.readyGate(handler)
		}
		if route.capability != public {
			handler = s.authorize(route.capability, handler)
		}
		api.Handle(route.pattern, handler)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", s.handleHealth)
	mux.HandleFunc("GET /openapi/v1.json", s.handleOpenAPI)
	mux.Handle("/api/", api)
	mux.HandleFunc("/", s.handleStatic)
	return s.bodyLimit(s.recover(s.cors(mux)))
}
