package router

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
)

// 确认按 submitId 查询的静态段路由不会与 /:id 通配路由冲突（冲突会在 Gin 注册时 panic）。
func TestGenerationJobSubmitRouteDoesNotConflict(t *testing.T) {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	group := r.Group("/api")
	group.POST("/generation/jobs", func(c *gin.Context) { c.Status(http.StatusNoContent) })
	group.GET("/generation/jobs", func(c *gin.Context) { c.Status(http.StatusNoContent) })
	group.GET("/generation/jobs/by-submit/:submitId", func(c *gin.Context) { c.String(http.StatusOK, c.Param("submitId")) })
	group.GET("/generation/jobs/:id", func(c *gin.Context) { c.String(http.StatusOK, "id:"+c.Param("id")) })
	for _, target := range []string{"/api/generation/jobs/by-submit/key-1", "/api/generation/jobs/job-1"} {
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, target, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: HTTP %d", target, rec.Code)
		}
	}
}
