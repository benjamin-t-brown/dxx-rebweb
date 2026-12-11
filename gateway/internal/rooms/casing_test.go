package rooms

import (
	"reflect"
	"testing"
)

func TestLobbyKeepsTypedCallsignCaseAndRejectsCaseCollisions(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, lc := hostedLobby(t, h, srv, lobbyRequest(), "Ben")
	if _, httpResp, err := dialLobby(t, srv, resp.ID, "ben", "", ""); err == nil {
		t.Fatal("'ben' joined alongside 'Ben'")
	} else if httpResp == nil || httpResp.StatusCode != 409 {
		t.Fatalf("collision response: %v %v", httpResp, err)
	}
	lc.send(`{"type":"chat","text":"hi"}`)
	ev := lc.waitFor("Ben's chat", func(ev map[string]any) bool { return ev["type"] == "chat" && ev["text"] == "hi" })
	if ev["from"] != "Ben" {
		t.Fatalf("chat from %v, want Ben", ev["from"])
	}
}

func TestEngineNamesMapBackToRosterNames(t *testing.T) {
	h, _ := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	r := &room{id: "x", matchNames: []string{"Ben", "Cy"}}
	if got := r.rosterName("ben"); got != "Ben" {
		t.Fatalf("ben -> %q", got)
	}
	if got := r.rosterName("late"); got != "late" {
		t.Fatalf("unrostered -> %q", got)
	}
	rows := []matchScore{{Name: r.rosterName("ben"), Kills: 5, Deaths: 2}, {Name: r.rosterName("cy"), Kills: 1}, {Name: r.rosterName("late"), Kills: 1}}
	s := &matchSummary{MissionTitle: "Hydros2", Level: 1, LevelCount: 1, Players: rows}
	s.Winner = winningName(rows)
	h.m.mu.Lock()
	h.m.publishSummaryLocked(r, s)
	hist := r.chatHistory.snapshot()
	h.m.mu.Unlock()
	if len(hist) != 4 || hist[0].Text != "Game on Hydros2 complete! Winner: Ben" || hist[1].Text != "- Ben | k/d 5/2" {
		t.Fatalf("history: %+v", hist)
	}
	want := []chatSpan{{T: "Game on "}, {T: "Hydros2", Hl: true}, {T: " complete! Winner: "}, {T: "Ben", Hl: true}}
	if !reflect.DeepEqual(hist[0].Spans, want) {
		t.Fatalf("spans = %+v", hist[0].Spans)
	}
	wantRow := []chatSpan{{T: "- "}, {T: "Ben", Hl: true}, {T: " | k/d 5/2"}}
	if !reflect.DeepEqual(hist[1].Spans, wantRow) || hist[1].Cue != "summary" {
		t.Fatalf("score line spans = %+v cue %q", hist[1].Spans, hist[1].Cue)
	}
}

func TestTieSpansHighlightEveryTiedName(t *testing.T) {
	h, _ := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	r := &room{id: "x"}
	rows := []matchScore{{Name: "Zed", Kills: 4}, {Name: "Amy", Kills: 4}, {Name: "Low", Kills: 1}}
	s := &matchSummary{MissionTitle: "Misery", Level: 1, LevelCount: 1, Players: rows, Winner: "Tie"}
	h.m.mu.Lock()
	h.m.publishSummaryLocked(r, s)
	hist := r.chatHistory.snapshot()
	h.m.mu.Unlock()
	want := []chatSpan{{T: "Game on "}, {T: "Misery", Hl: true}, {T: " complete! Tie: "},
		{T: "Amy", Hl: true}, {T: ", "}, {T: "Zed", Hl: true}}
	if !reflect.DeepEqual(hist[0].Spans, want) {
		t.Fatalf("spans = %+v", hist[0].Spans)
	}
}

func TestSpansSurviveChatHistory(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, _ := hostedLobby(t, h, srv, lobbyRequest(), "Ben")
	h.m.mu.Lock()
	r := h.m.rooms[resp.ID]
	h.m.publishSummaryLocked(r, &matchSummary{MissionTitle: "Hydros2", Level: 1, LevelCount: 1, Winner: "Ben",
		Players: []matchScore{{Name: "Ben", Kills: 3}}})
	h.m.mu.Unlock()
	lc, _, err := dialLobby(t, srv, resp.ID, "Cy", "", "")
	if err != nil {
		t.Fatal(err)
	}
	ev := lc.next("chat_history")
	msgs, _ := ev["messages"].([]any)
	if len(msgs) == 0 {
		t.Fatalf("no history: %v", ev)
	}
	spans, _ := msgs[1].(map[string]any)["spans"].([]any)
	if len(spans) != 4 || spans[3].(map[string]any)["t"] != "Ben" || spans[3].(map[string]any)["hl"] != true {
		t.Fatalf("history spans: %v", spans)
	}
}
