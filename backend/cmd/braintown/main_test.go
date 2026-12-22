package main

import (
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/ardihikaru/brain-town/backend/internal/store"
)

func TestHealthzReportsTheQueue(t *testing.T) {
	st, _ := store.New(nil)
	w := httptest.NewRecorder()
	healthz(st)(w, httptest.NewRequest("GET", "/api/healthz", nil))
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"ok":true`) || !strings.Contains(w.Body.String(), `"pending":0`) {
		t.Errorf("%d %s", w.Code, w.Body)
	}
}
